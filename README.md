# Szechuan Sauce

In 2017 a Rick and Morty joke brought a sauce back for one day, far more people turned up than there were packets, and it ended in angry crowds. The software version of that day is a flash sale: 1,000 items go on sale at a set time, and tens of thousands of people press "buy" in the same second.

Most of my work has been e-commerce for high-volume Shopify and Wix stores, and the first minute of a big sale is where things break. "Design a flash sale" is also the classic system design question, and it usually gets answered on a whiteboard. I wanted to answer it with numbers.

The store owes its buyers four things that day, in this order:

1. Never sell item 1,001.
2. Never lose a sale the buyer was told went through.
3. Stay up, and give everyone an answer, including the people who get nothing.
4. Be fair about who gets one, and don't let bots take the drop.

Underneath are four problems: thousands of transactions fighting over one row of stock, a waiting room that turns a stampede into a line, reservations that go back into stock when checkout times out, and bots, with no third-party service to lean on. I built six ways to run the purchase, one of them broken on purpose, and measured all of them under the same load on my laptop. After every run, a checker I wrote separately from the purchase code proves that nothing was oversold or lost.

It runs at **[szechuan.najafov.dev](https://szechuan.najafov.dev)**. You pick an approach, turn the waiting room on or off and start a drop of 1,000 packets with 2,000 simulated buyers. The page shows the stock, the line, the sold count and an oversell counter while it runs, and the checker's verdict once it settles. Pick `naive` to watch it oversell. One drop runs at a time, at most one every 10 minutes, and each ends on its own after two minutes. You can also join a drop yourself: wait in the line, see your position and pay before your hold runs out. The demo runs under CPU caps on a server it shares with my other projects, so it shows how each approach behaves, not how fast it is. The measured numbers are below and on the [results page](https://szechuan.najafov.dev/results).

## Six ways to take the last packet

Every purchase comes down to one question: is there a unit left for this buyer, and can I take it before anyone else does? These are the six answers. They sit behind one interface and each drop picks one.

| approach | how it takes a unit |
|---|---|
| `naive` | reads the stock, then writes back what it read minus one, with no lock. The planted bug |
| `update` | one statement: `UPDATE ... SET available = available - 1 WHERE available > 0`, with the reservation inserted by the same statement |
| `for_update` | `SELECT ... FOR UPDATE` on the stock row, then the insert and the decrement, in one transaction |
| `optimistic` | a version column, and up to 8 attempts with jittered backoff when someone else got there first |
| `redis` | a Lua script pops a free slot from a set in Redis, and Postgres stores the order with that slot |
| `queue` | purchases go into a Postgres table, and one consumer per drop decides them in batches, in arrival order |

`update` is what I'd reach for first, and it turned out to be the one to beat. Under READ COMMITTED, an UPDATE that waited for a locked row checks its WHERE again against the newest version, so two buyers can never both take the last unit. The decrement and the insert are one autocommitted statement, so no round trip to the client happens while the lock is held. What's left is the commit: the lock is held until the WAL is flushed, so the hot row can't go faster than the disk can fsync. I measure with `synchronous_commit` on, because turning it off is how you lose a sale you already confirmed.

`for_update` is where most ORMs lead you. It's correct for the same reason, but it holds the lock across three round trips, and every buyer who arrives after the sell-out still queues on the lock just to read a zero.

`optimistic` sounds like it should avoid the lock. In Postgres it doesn't. The conditional UPDATE still waits for whoever is committing and only then finds out the version moved, so every failed attempt pays a lock wait and a round trip, and its retry lands at the busiest moment.

`redis` is the part I spent the most time on. Redis is fast, but I don't let it be the source of truth. A reservation in Postgres carries its slot number, a partial unique index lets a slot be held only once, and a foreign key keeps slots between 1 and N. Whatever Redis gets wrong (a lost write, a restart that went back in time, a slot given back twice), the cost is a failed insert and a retry, never an oversell. A reconciler in the worker compares the set with Postgres and repairs it after Redis loses data. The safety has a price in two places. Only the request that popped a slot may insert it, so two requests from one account at the same moment pop two slots, the unique index on the account picks one, and the other slot goes back. And a request that dies after its pop keeps that slot out of sale for the 10-second grace, until the reconciler gives it back, unless the buyer retries with the same idempotency key and takes its own claim over.

`queue` gives up the instant answer. The API inserts the request and waits up to 2 s for the consumer to decide it, and otherwise answers 202 and the buyer polls. The consumer holds an advisory lock for its drop, so there is exactly one, and in the lab a second worker takes over when it dies. I used a Postgres table and not Redis Streams for two reasons: an accepted request survives a crash, and it changes one variable against `update`, with the same database and the same disk, so if it wins, the structure won.

Some things are the same for all six. One item per account is a unique index, which is also the idempotency store: a retry with the same key gets its hold back, and a different key gets told it already has one. A hold lasts 10 seconds in the lab and 30 in the demo while a simulated payment runs, and a payment fails one time in ten. A sweeper in the worker gives expired holds back every 200 ms. Confirm and expiry are both UPDATEs of the same row out of `held`, so exactly one of them wins, and a test fires both at the same moment 10,000 times under `update` and again under `redis`, the two ways a unit goes back to stock. Every measured run and every end-to-end test runs two API instances, so nothing can pass by keeping state in one process.

## How I know nothing was oversold

I don't believe a run's numbers until the checker has replayed every commit from the WAL. It lives in its own package and shares nothing with the API but the database and the list of approach names. It checks four things:

- **No oversell, at any moment.** Held plus sold never exceeds the stock, read commit by commit through a logical replication slot, not just at the end.
- **No lost stock.** When the drop ends, stock left plus live holds plus orders equals the starting stock, and every expired or cancelled hold went back exactly once.
- **One per account.** A retry with the same idempotency key never buys twice.
- **Every "yes" is real.** Every purchase a buyer was told succeeded is in Postgres.

A checker that never fails proves nothing, so `naive` is there to fail it. It has to oversell in every run or the run counts as wrong, and it does: by 1,178 units at a burst of 2,500 and by 2,734 at 10,000 (medians of three runs). I also planted nine bugs, each in a test-only variant of one piece of the real code, like an `update` that inserts even when the decrement matched no row, or a `redis` release that forgets to give the slot back. Each one has a test where the checker or a database constraint has to catch it.

The widest check was a campaign of 200 runs, each with a random approach, a random fault and a random moment to inject it. 0 of them ended with a wrong verdict.

## What the numbers say

All of it ran on my laptop, because the server was too busy to measure on. Before deciding, I ran the same reference cell ten times on the laptop and three times on the server. The laptop's throughput spread 2.1%. On the server the p50 spread 107% to 247% within 45 minutes, since my other demos keep 1.5 to 2.6 of its four cores busy all the time. So the series run on an i7-1270P under WSL2, plugged in, with everything else closed, and the system under test and the load generator pinned to separate cores. Every result in `bench/results` records those conditions.

The load is open-loop. Buyers arrive on a schedule (a burst in one second, then a tail) whether or not the system keeps up, and latency counts from the moment a request was scheduled to go, not from when the generator got around to sending it. Otherwise a slow server slows the generator down and its own queueing disappears from the numbers. I wrote the generator myself, because it has to play the edge proxy (a pool of 256 connections per API instance, with `X-Forwarded-For` set so one laptop looks like 1,000 addresses), and I checked it against k6 on the same schedule, with a planted stall it has to show.

The experiments have names, E0 to E6, which the results page and `bench/results` use too. E0 is the lab checking the laptop and itself, E1 is the runs without the waiting room, E2 is the drop with the room, and E3 is faults, without the room and with it. E4 is the bot fleet against the defenses, and E5, what the proof of work costs a script and a phone, is next to it under Bots. E6, how late an expired hold goes back, is under What I'd change.

Capacity first. Each approach at a constant purchase rate, stepped from 100 to 3,200 a second, three sessions, medians:

| approach | sustained, a second | most it reached, a second |
|---|---|---|
| `update`, 8 connections per instance | 200 | 275 |
| `update`, 20 | 200 | 247 |
| `update`, 64 | 200 | 204 |
| `for_update` | 100 | 216 |
| `optimistic` | 100 (under 100 in one session of three) | 100 |
| `redis` | 1,600 | 3,221, the top of the ladder |
| `queue` | 1,600 | 3,200, the top of the ladder |

Sustained means p99 under 100 ms, no errors and at least 95% of the offered rate. The disk under these sessions did about 291 fsyncs a second, and `update` topped out at 247 purchases a second on it. That is the hot row's ceiling, and it's set by the disk, not by Postgres or Node. More connections made it worse, not better: 275 at 8 per instance, 204 at 64. `redis` and `queue` reached the top of the ladder. In probe runs offered 6,400 a second, `redis` did about 3,400 and `queue` about 4,000.

Then the drop itself, 1,000 units and 10,000 buyers in one second, without the waiting room:

| approach | sold out | hold p50 | hold p99 | errors | oversell | left unsold |
|---|---|---|---|---|---|---|
| `naive` | 4.9 s | 7.0 s | 9.9 s | 51% | 2,734 | n/a |
| `update` | 4.1 s | 2.0 s | 4.0 s | 0 | 0 | 0 |
| `for_update` | 4.7 s | 2.7 s | 4.6 s | 0 | 0 | 0 |
| `optimistic` | never | 3.3 s | 9.8 s | 90% | 0 | 876 |
| `redis` | 0.56 s | 230 ms | 525 ms | 0 | 0 | 0 |
| `queue` | 0.32 s | 203 ms | 311 ms | 0 | 0 | 0 |

What I take from it:

- **The simple approach holds up better than I expected.** `update` sells 1,000 units in about 4 seconds with no errors, and at 20,000 buyers it still sold out in 4.2 s with no errors. At 20,000, 32% of `for_update`'s requests failed or timed out.
- **`optimistic` is the worst at every load.** It never sold out: about 876 of 1,000 units were still there when the drop ended, because 90% of requests gave up. I expected it to lose, but not by that much.
- **`redis` and `queue` sell out 7 to 13 times faster than `update`**, at the price of a second system to keep honest (`redis`) or an answer that can come later (`queue`).
- **Saying no is a different race.** Under `redis` a buyer hears "sold out for now" in 1.4 ms at the median, and under `update` in 11 ms, but that answer isn't final while holds can still lapse, so the buyer keeps asking. `queue` keeps about one waiting request per live hold and tells it a final answer once the hold is paid or lapses, so its median "no" took 4.8 s, but it was final.

The target was 50,000 buyers. The generator gets about 10,000 arrivals a second out of its four vCPUs before it falls behind its own schedule, and a run where it lags more than 20 ms at p99 doesn't count. So the series stop at 10,000, and at 20,000 for the Postgres approaches, which kept the generator inside that rule. `redis` and `queue` at 20,000 are probe runs only.

One thing changed under me. The commit floor, the fsyncs a second this disk can do, fell from about 500 to about 300 between 2026-11-05 and 2026-11-07, after a restart of the WSL VM. I kept the older series in the repo, but nothing on this page compares across that line. Everything above ran after it. In December the floor went back up to about 550, and I kept the sessions since then apart as a second epoch, with a baseline of its own (see the baseline below).

The full tables, with ranges, the other bursts and every session that was sent back, are on the results page and in `bench/results`.

## Faults in the middle of a drop

I killed an API instance, the worker and Redis (in four different ways) and slowed Postgres while buyers were buying. Every one of the 81 runs got the verdict it should: clean for the five correct approaches, and an oversell for `naive`, which ran as the control. What the faults cost, at 10,000 buyers, against the same approach without them:

| fault | what it cost |
|---|---|
| an API instance killed | `update` sold out in 4.4 s instead of 4.1. `redis` took 2.7 s instead of 0.56, with p99 at 2.0 s. `queue` left 29 to 48 units unsold |
| the worker killed | the other worker took over. `update` sold out in 4.6 s instead of 4.1, and `redis` and `queue` didn't notice |
| Postgres slowed by 5 ms each way | `update` didn't slow down (3.9 s, against 4.3 s through the same proxy with no delay). `for_update` went from 5.3 s to 14.6 s |
| Redis restarted, killed, killed with its last writes cut, or wiped | `redis` still sold out in 0.56 to 0.59 s. Its p99 went from about 0.5 s to 1.7 to 1.8 s, except when wiped |

The slow Postgres row is why I measured both pessimistic forms. A lock held across three round trips pays the network delay three times while every other buyer waits, and a lock held inside one statement doesn't pay it at all.

The `queue` row with the API kill is the one I'd fix first, and it gets worse with more load (see the end).

## The waiting room

Without a room, who gets a packet is a lottery nobody agreed to. At 10,000 buyers, 85 to 88% of the winners got a unit while somebody who arrived before them got nothing, and that's about the same for every approach. So it isn't the database deciding who wins, it's reaction time and the queue in front of the API.

The room turns the stampede into a line:

- **Joining** costs a small proof of work, then the buyer gets a ticket signed with HMAC that carries their place, so a position can't be forged or handed to someone else.
- **Before the start, the line is a lottery.** A buyer's place is an HMAC of their account, fixed per drop, so leaving and joining again can't draw a better number. With strict first-come order, the line would be a race to the second the room opens, and a script wins that race every time. After the start it's first come, first served.
- **Admission** runs in the worker, a few buyers every 100 ms, at 0.8 of what the approach sustained in the capacity runs, and never more than there are units nobody else has been offered. So everyone admitted can get one, and nobody waits in line just to be told no at checkout. An admission is signed, bound to the buyer's session and lasts 10 seconds, and the purchase API refuses anyone without a valid one.
- **Polling, not streaming.** The server tells each buyer when to ask again, every second at the front and every 30 seconds at the back. Holding 50,000 open streams across two Node processes for a number that changes once a second wasn't worth it.

The line lives in Redis, because 50,000 joins in a second as Postgres commits would fight the purchases for the same WAL flushes. If Redis loses the tail, every poll puts its ticket back, so the line repairs itself within one poll interval. If Redis is wiped, admission pauses for 30 seconds while the polls rebuild the line, then carries on from the cursor saved in Postgres.

Then the same drop with the room in front (E2): 10,000 buyers and the tail, half of them arriving in the minute the room is open before the start, each solving the proof of work in my phone's measured time, and every approach admitted at 0.8 of what it sustained in the capacity runs. I ran it on two nights, the second after the room's fixes below. The first night's sessions stay in the results, and I quote them where they differ. Five sessions of the second night, medians:

| approach | admitted a second | sold out | without the room | admission p50 | admission p99 | hold p50 |
|---|---|---|---|---|---|---|
| `naive` | 160 | 9.0 s, oversold by 9,345 | 4.9 s | 35.5 s | 69.4 s | 1.8 s |
| `update` | 160 | 11.5 s | 4.1 s | 4.1 s | 17.4 s | 91 ms |
| `for_update` | 80 | 26.8 s | 4.7 s | 7.3 s | 22.7 s | 8.6 ms |
| `optimistic` | 80 | never, 545 left unsold | never, 876 left | 55.8 s | 120.9 s | 4.3 s |
| `redis` | 1,280 | 5.1 s | 0.56 s | 1.4 s | 14.2 s | 381 ms |
| `queue` | 1,280 | 5.1 s | 0.32 s | 1.3 s | 14.4 s | 740 ms |

Admission counts from the start for anyone who arrived before it.

- **The line is fair the way it promises.** In every run but `naive`'s, nobody who arrived after the start got a unit while somebody who arrived before them went without. In the runs without the room, 85 to 88% of the winners had somebody like that, who arrived earlier and got nothing. Before the start the lottery decides, as designed. Nobody got a unit while someone ahead of them in the line went without either, except under `optimistic` and `naive` (below).
- **Everyone admitted got one.** For `update`, `for_update`, `redis` and `queue` the winners equal the admissions in every run, 1,059 to 1,069 for 1,000 units, the extra being units that came back from a cancel or a failed payment and went out again.
- **The price is time.** The admission rate sets a floor, 6.25 seconds for 1,000 units at 160 a second and 12.5 at 80, and the runs take up to about two and a half times that: `update` sells out in 11.5 s instead of 4.1, `for_update` at 80 a second in 27, and `update` at 100 a second in 24. I traced the rest in one run of each. The room offers the first 1,000 units at its rate, then offers again every unit that comes back from a failed payment, a cancel or a lapsed 10-second hold, a few every two seconds, and the drop isn't sold out until no unit is left unheld. In return checkout is quieter for the two that lock in Postgres: an admitted buyer's hold comes back in 91 ms at the median on `update` and 8.6 ms on `for_update`, against 2.0 and 2.7 s in the stampede. `update`'s was 21 ms in the first night's sessions and is 25 to 101 ms in these. None of that waits for a connection, and I haven't traced the rest. `redis` and `queue` don't get that: their holds took 381 and 740 ms behind the room against 230 and 203 ms without it, and most of that is spent before a request reaches them. Every request reaches the API through a client with a pool of 256 connections per API instance. In production the demo's Next.js server has one and its simulated crowd has its own, and in the lab the load generator has one. In each, the room's status polls share the pool with the purchases. So a purchase behind the room waited 145 to 450 ms at the median just for a connection, where without the room it waited none. When I traced the first night's runs, taking that off left `redis` at 183 to 198 ms, a little faster than without the room, while `queue` kept about 100 ms more that I haven't traced. The polls waited too, up to about 2 seconds in the first seconds after the start, and since a person hears an admission on the poll that comes back, the arrival-to-admission times for those two carry some of that. That wait belongs to the system as I built it, not only to my lab, because the demo's server sends a buyer's polls and purchases through the same pool. A pool of their own in the generator alone would have measured a front door the demo doesn't have, so I left it as it is. They are also admitted at the same rate, and in the first night `redis` took twice as long as `queue` to sell out. That one was a bug in the room: for a `redis` drop it counted a purchase in flight twice, once as a slot claimed in Redis and once as an admission not yet used, so its first pass stopped one to four units short and offered them only when the burst's claims had drained, about 4.8 seconds in, by which time cancels were coming back. The fix is #135. Run again with it, `redis` sold out in 4.9 to 5.2 s in four sessions of five, next to `queue`'s 4.9 to 5.2, against 8.9 to 10.5 s before. In the fifth, a buyer cancelled after two failed payments 4.6 s in, before the last unit was taken, and the drop waited for the room to offer that unit again, until 9.7 s. That's the same give-back as above, and `queue` can hit it too.
- **Asking again costs more now, and it comes in waves.** Since the room's final answer changed (#128, below), nobody hears a final sold out while a unit could still come back, so the people behind the last unit keep asking until the drop ends. In the 54 room runs of E2 and E4, nobody asked again sooner than 5 seconds after hearing "sold out for now", so N of them cost at most N/5 polls a second over any 5 seconds. But a drop that sells out in 5 seconds tells 6,200 to 7,800 people in the first two seconds after it, and tells every one of them to come back in exactly 5, so their polls arrive together: 4,218 to 6,826 in the busiest second under `redis` and `queue`, 2.1 to 3.4 times N/5 for the 9,900 or so who hear it in all. In those runs, still with the plain 5-second pause, only 2 of about 30,800 turns went to someone who had heard "sold out for now", both the first person past what the live holds could reach, with 9.1 and 9.8 seconds of their 10-second turn left, and the least anyone had left when they heard of their turn was 7.8 seconds. So I changed the pause to break the waves up. That first person keeps exactly 5 seconds, one buyer of slack for a count a moment old or a unit that goes out twice, and everyone further back draws a pause from 5 to 6.5 seconds. That should spread the waves while N/5 still holds, and I'll measure it in the next window. It's a limit, not a promise: a hold cancelled quickly can pass its unit on more than once within a pause, so someone further back could still be let in mid-pause and hear of it with about 3.5 seconds of the turn left. That didn't happen in these runs. Against the first night's sessions the room's status polls rose by 19 to 34% under `redis`, `queue` and `naive`, because the whole line now waits about 25 seconds instead of leaving on an early final, and by 10 to 13% under `update` and `for_update`, which sell out later.
- **The room doesn't save `optimistic`.** Admitted at 80 a second, below the 100 it sustained in two capacity sessions of three, it never sold out in any of the five sessions and left 506 to 561 units unsold. The room kept letting people in, about 5,450 of them, because the units were still there, and 35% of their requests were still answered busy. In 20% of the pairs, someone further back in the line got a unit that someone ahead of them didn't. The room limits who may try, and it can't make the retries cheaper.
- **`naive` still oversells, and now the room lets everyone in.** It oversold by 9,094 to 9,409. The room admits as many people as the stock counter says are left, and `naive`'s counter goes wrong under its own races. In the first night 8,511 to 8,750 people heard a final sold out from the moment it sold out, about 9 seconds in, and left without being let in, so the admissions stopped 17 to 20 seconds in, at 2,250 to 2,489, and `naive` oversold by 1,179 to 1,408. With #128 nobody heard final before the end. 8,450 to 8,747 heard "sold out for now" and kept asking, and the room went on letting them in at its full rate, about 1,500 every 10 seconds, until all 11,000 were in, 73 to 75 seconds in. 10,875 to 11,000 of them got one. Letting in 11,000 at 160 a second takes about 70 seconds, so the median person waited 35.5 s to get in. And the few who went without were nowhere in particular: in 52% of the pairs of a winner and someone who went without, the one who went without was ahead in the line, about what chance gives, and 27% of the winners arrived after somebody who got nothing.
- **`update`'s sell-out splits in two behind the room, and that comes from what I measure.** At 0.8 it took 9.1 to 11.5 s in three sessions and 20.9 s in the other two, and the other rates split the same way. Sold out here means the first moment all 1,000 units are taken at once, held or bought. About 5% of the simulated buyers take a hold and walk away, and their 10-second holds start lapsing 11 to 12 seconds in. I traced all 14 `update` runs behind the room in the first night. The 9 fast ones had every unit taken before that first lapse and sold out at 7.4 to 12.4 s. The other 5 were 2 to 17 units short at that moment, and from then on a lapsed hold came back every 120 to 200 ms until 17 to 23 seconds in, so some unit was always on its way to the next buyer, and the stock only filled 1 to 3 seconds after the last one, at 18.6 to 25.2 s. At 100 a second the first pass can't finish in time, so all three of those runs are slow. From 160 up it comes down to the last one to three units, sent back by cancels just before the first lapse, which is chance in the simulated payments. So a run lands either before the lapses or after them, never in between, and one run's sell-out time says more about which side it landed on than about the approach. Run again, the 14 split 8 and 6, fast at 7.4 to 12.4 s and slow at 20.9 to 24.2 s, with all three at 100 a second slow again.

`update` also ran at other shares of its capacity in sessions 8 to 10, so the 0.8 row here is from those three too:

| admitted a second | share | sold out | hold p50 | hold p99 |
|---|---|---|---|---|
| 100 | 0.5 | 24.2 s | 9.5 ms | 108 ms |
| 160 | 0.8 | 11.5 s | 91 ms | 553 ms |
| 200 | 1.0 | 12.4 s | 150 ms | 1.3 s |
| 300 | 1.5 | 10.0 s | 596 ms | 1.7 s |

Above 0.8 the room stops buying anything. The sell-out takes about the same time, 12.4 s at 1.0 and 10.0 s at 1.5 against 11.5, with a slow run in one session of three at 0.8 and at 1.0, and checkout gets slower again. That's the reason for 0.8.

The faults again, with the room in front (E3 with the room): `update`, `queue` and `redis`, three sessions, with each kill or Redis fault landing 8 seconds after the start on a running room. Every one of the 45 runs got the verdict it should: nothing oversold, and every unit accounted for as sold, held or back in stock. `naive` oversold as the control.

| fault | what it cost behind the room |
|---|---|
| an API instance killed | `update` sold out in 9.0 to 9.5 s, but one run of three ended with a unit unsold (below). `queue` sold out in 4.8 s with no unit left over, where without the room it left 29 to 48 |
| Postgres slowed by 5 ms each way | `update` sold out in 19.9 to 21.2 s, against 10.0 to 21.9 through the same proxy without the delay. `queue` didn't notice |
| Redis restarted or killed | `redis` sold out in 10.4 to 16.1 s after a restart and 10.4 to 17.2 s after a kill, slow in the same session both times, against 9.7 without a fault |
| Redis killed with its last writes cut | `update` took 9.6 to 28.4 s and `redis` 26.3 to 31.4 s, against about 10 |
| Redis wiped | `update` took 40.7 to 41.4 s and `redis` 10.4 to 41.0 s, the 30-second pause while the polls rebuild the line |

`queue` sold out in under 5.2 s every time, before the Redis faults at 8 s, so its Redis rows only show that nothing broke afterwards. In the one fast run of `update` with its writes cut and of `redis` wiped, the admissions made before the fault were already enough to sell out. In the others the last units came back after it and had to wait for the room to recover. The `redis` rows also ran with the room bug above that counted a `redis` purchase in flight twice (#135). In E2 it held each `redis` drop's last few units back until about 4.8 seconds, and it would have done the same here, so those drops were still selling when the faults landed at 8 seconds, and the 9.7 s they're compared with is the first night's, with the bug in too. With the fix, E2's `redis` sold out in 4.9 to 5.2 s in four sessions of five (above), so most of these drops would be over before the faults. I haven't rerun these rows, and as designed they would then mostly show that nothing broke afterwards.

The unsold unit is a bug in the room, and the kill only set it up. The room tells someone "sold out, final" once nothing is left and there are at least as many people ahead of them as there are live holds, on the idea that only those holds can give a unit back. But a unit that comes back is offered again, and it can be held and come back a second time. In that run, 6,609 people were told "final" between 21 and 25 seconds in and stopped asking. Then more units came back than there had been people ahead of some of them, and the room's next offers went to people who had already left. Each offer took 18 seconds to lapse, the next 40 in line had all gone, and the 3,296 people still waiting further back never reached the unit before the drop ended. The checker had nothing to flag: the unit was there, unheld, the whole time. The same rule told 9,928 people "final" in E2's slowest `update` run, and three units came back after that too, but they happened to reach people who were still asking. The fix is #128, which tells nobody "final" until the drop has ended. E3 with the room stands as measured with the bug in, and E2 above and E4 under Bots ran again with the fix.

## Bots

With no third-party service, the most I can promise is that a bot gets about its share of the line, and that takes all the defenses working together. They are:

- 3 new accounts an hour per address, and one item per account.
- 3 places in the line per address per drop.
- An admission that only works for the session it was given to.
- A proof of work before joining, small enough for a phone.

I ran a simulated fleet against them: 1,000 addresses, each signing up ten accounts and joining the line, plus bots that hammer the purchase API before the start and bots that try to get around the room (replaying another session's ticket or admission, or forging a ticket with a better place). These are smoke runs, one each, with `update`, 10,000 buyers of whom half arrive before the start, and the room on:

| what I switched off | the fleet's share of the units |
|---|---|
| nothing, every defense on | 36.9% |
| the cap on places counted per account instead of per address | 37.3% |
| no limit on accounts per address | 37.9% |
| both of those | 67.0% |
| trusting every proxy hop, so a bot picks its own address | 67.1% |

The first two back each other up. Either one alone still holds the fleet to three places per address, so switching one off changes nothing, and switching both off hands the fleet two thirds. In every run the fleet's share of the units followed its share of the lottery's entries. The bots that hammered the purchase API before the start got nothing, since a drop with a room refuses any purchase without an admission. When I made the purchase accept any admission, bots that passed theirs to twin accounts got the twins a unit, which is why an admission is bound to its session.

What it costs honest people:

- **A shared address.** A carrier NAT can put thousands of phones behind one address, and the fourth of them to join is refused. The lab spreads its people over addresses by a hash, two to an address on average, so some addresses get four or more. In the bot series below, every run with the room and the limits on had that cap turn away 1,190 of its 11,000 people, 10.8%, before the fleet had anything to do with it. A carrier NAT would turn away far more.
- **The server's own overload.** The account limit counts attempts, not successes, so a sign-up the server answered with a 503 still uses up that address's hour. In one smoke run, 1,089 of the fleet's sign-ups got a 503 in the burst before the start. Refunding them would give bots free retries exactly when the server is overloaded, so I kept it, and a household behind one address can lose its hour to my overload.

None of this stops a determined, distributed bot. With enough addresses it gets its share, and the share grows with the addresses. What would stop it is everything I left out on purpose: a verified phone or payment method per account, device attestation, fingerprinting, a CAPTCHA, address reputation, purchase history.

I measured both sides of the proof of work (E5). `openssl` on one P-core of my laptop does 7.18 million hashes a second, so a script solves a join's challenge in 296 ms at the median and 557 ms at p99, and a thousand joins cost it about 290 core-seconds. My iPhone 16 Pro, in Chrome on the live `/pow` page, does about 2 million a second. Scaled up from 100 solves at 14 bits, a join's challenge takes it 980 ms at the median and about 2.0 s at p99. 20 real solves at 18 bits had a median of 893 ms, and that isn't the scaling overstating the phone: those 20 challenges happened to need 13% fewer hashes than expected, while the phone hashed 4% slower on them. So a person waits about three times as long as the script. The API checks a solution in 11 µs, about 27,000 times faster than the script solved it. That asymmetry is what a proof of work is for, but it still only slows a bot down: a script with a core for every join is held up by about a third of a second. A GPU, or a solver tuned past `openssl`, is outside that model.

I wanted about a second on a mid-range phone, and mine is a high-end one. A mid-range Android is likely slower, and I haven't measured one, so read that second as a best case. The difficulty stays at 18 bits.

Then the fleet in a proper series (E4): `update`, 10,000 buyers and the tail, half of them early, three sessions, run again after the room's fix and #133 below. No cell's share moved by more than 2.5 points between sessions, so these are medians:

| defenses | the fleet's addresses | the fleet's share of the units |
|---|---|---|
| none, and no room | 1,000 | 19.5% |
| the room alone, no limits | 1,000 | 64.0% |
| the limits, no room | 20 | 1.9% |
| the limits, no room | 1,000 | 4.6% |
| everything, the lottery before the start | 20 | 1.4% |
| everything, the lottery before the start | 1,000 | 37.2% |
| everything, strict first-come before the start | 20 | 5.9% |
| everything, strict first-come before the start | 1,000 | 99.8% |

- **Strict first-come hands the drop to the fleet.** Its 3,000 accounts join the moment the room opens, at script speed, ahead of every person, and took 997 to 998 of the 1,000 units. With 20 addresses it gets its 60 places at the front, 5.9%. The lottery holds the same fleet to 37.2% and 1.4%, about its share of the entries (38% and 1.2% by the formula). Those entries are the 9,810 people the cap of three per address let in, plus the fleet (see the shared address above). This is the number behind the lottery.
- **The room alone makes it worse.** With no limits, all 9,000 of the fleet's accounts join, they are about 62% of the lottery, and they took 64% of the units, three times what the same fleet got racing people with no room at all. The room only works with the limits behind it.
- **Without a room, the limits look stronger than they are.** The fleet's share fell from 19.5% to 4.6% with 1,000 addresses and to 1.9% with 20, where nearly all of it went to the bots hammering the purchase API from just before the start. The limits refused those bots thousands of times, and they still got through. When I traced the rest, the limits hadn't refused a single purchase from the fleet's buying accounts, the ones it signs up three to an address. Two other things kept them out. The cap of three per address left the fleet 3,000 of them instead of 9,000 (60 with 20 addresses). And they press from the start, behind the crowd. In the first night the API counted each purchase against the limits in Redis before it read the clock, so a press sent up to about 180 ms before the start could be checked after it and get a unit. That ordering was a bug, and #133 fixed it by judging a press early by when it arrived. I ran these cells again with the fix and the numbers didn't move, and the fix isn't why. It works as built: every press that left the load generator's connection pool by 44 to 59 ms before the start, depending on the run, was told it was early. But people's presses sent in the last 185 to 30 ms before the start waited 400 to 480 ms at the median in that pool, the lab's stand-in for the demo server's, so they reached the API after the start and took the first race on their own. The fleet's first presses went into the same pool behind them, waited 4.15 to 4.6 s there at the median, and arrived after the drop had sold out at 4.1 to 4.4 s. So this row measures where the fleet stands in the client's queue, not what the limits stop. A fleet pressing about 150 ms early, as the hammer does, would be in the race, and that's the cell that would test the limits. With the room on, the hammer got nothing, and the bypass tricks got nothing in any run.

So I ran the cell that tests the limits (`e4-early`), the same two rows with the fleet's buying accounts pressing about 150 ms early. Before the first run I wrote down what I expected for the fleet's share of the holds: about 6 to 8% with 20 addresses and 20 to 40% with 1,000. The three sessions I kept ran at a later commit, all on one evening. The holds came out at 5.7 to 7.5% with 20 addresses and 32.0 to 37.6% with 1,000. One run with 20 addresses came in just under the low end, at 5.7%. The table shows the units the fleet bought:

| the fleet's addresses | pressing from the start (E4) | pressing 150 ms early (`e4-early`) |
|---|---|---|
| 20 | 1.9% (1.6 to 1.9) | 7.7% (6.0 to 7.8) |
| 1,000 | 4.6% (4.3 to 5.1) | 37.9% (33.8 to 38.7) |

These are the fleet's shares of the units, the median of three sessions and the range. This time its buying accounts were in the race in every run. At most a third of its buying accounts' first presses were told they were early. 40 to 60 of its 60 buying accounts bought a unit with 20 addresses, and 321 to 368 of its 3,000 with 1,000. The limits refused the fourth sign-up of every address. They never refused a purchase from the fleet's buying accounts, because an account that presses once is far below the purchase limits. So all the limits did to the buying accounts was cap them at three per address. With 1,000 addresses most of the buying accounts' presses still waited in the pool until after the sell-out. Only about one in ten got through in time. That was enough for about a third of the stock. The two series ran at different commits and on different flushes, so I can't compare them exactly. The gap only gives a rough idea of the effect. Without the room, a fleet with more addresses gets more units when it presses early.

None of these cells turns the proof of work off with the limits on, so I can't show what it adds here. My argument is its cost: the fleet's 3,000 joins take about 870 core-seconds at the script's rate, which an operator spreads over as many machines as it has, so I don't expect it to move these shares.

## Running it next to my other apps

The demo shares a 4-core server with my other projects, so every container has a CPU and memory cap, and I measured drops under the caps instead of guessing them, first on my laptop and then on the server itself. The whole thing gets 2.4 CPUs and about 830 MB: Postgres 1.0, the API 0.6, the crowd 0.3, web 0.2, the worker 0.15, Redis 0.1 and the daily backup 0.05. Postgres averages about 0.35 of a core in a drop, so its cap is room for the burst, not a share it keeps.

The crowd is the demo's simulated buyers. I planned 10,000 of them over 30 seconds and measured it first on my laptop, under the caps I had planned and with Postgres and Redis in memory. At 10,000 the crowd's own container ran out of CPU, sent its requests 441 ms late at p99 and got 64 orders through. At 5,000 it got 481. At 2,000 it sold out in about a minute, so the demo runs 2,000.

The server was harder. Its first two drops, with the lab's 10-second hold and Postgres capped at 0.35 of a core, sold 15 and 0 of 1,000. More than half of Postgres's busy backends were waiting for the stock row's lock, not for the disk, and the transaction holding that lock kept being frozen by the CPU cap in the middle of its statement, so the whole queue behind it stood still. Payments arrived after their holds had run out, and every unit that went back was taken by another buyer and ran out again. I tried a 30-second hold first with Postgres on the 20 ms CPU period that fixed the API's freezes (below), still at 0.35, and it sold 91: on a host this busy a short slice of quota often ran out before the host got round to using it, and the lock waits got longer. With the same hold and Postgres allowed a whole core on the default period, a drop of 2,000 with `update` sold out in 85 seconds. Postgres's average barely moved, about a third of a core, but the lock's holder was no longer stopped in the middle of the burst. The hold mattered there too: with the API at 0.4, the slowest payments (p99) reached the API 20 seconds after their hold, twice the lab's 10. Raising the API to 0.6 brought that to 8 seconds, and the drop sold out in 79 seconds. The lock wait at the median was 34 ms, against 360 in the drop that sold 91. The crowd itself sent its requests up to 623 ms behind schedule at p99 on the server, later than at 10,000 on my laptop, while its CPU peaked at 0.26 of its 0.3, so I read that as the busy host too.

The laptop run also found the most interesting bug of the deployment. The rate limits use their own Redis client with a short timeout, and if Redis didn't answer in time, the purchase limits failed open rather than blocking every purchase. With a 50 ms timeout, the opening burst failed them open again and again, with Redis answering fine:

| API CPU | Redis CPU | CPU period | timeout | times the limits failed open |
|---|---|---|---|---|
| 0.4 | 0.1 | 100 ms, Docker's default | 50 ms | 36 |
| 0.6 | 0.1 | 100 ms | 50 ms | 10 |
| 0.4 | 0.1 | 20 ms | 50 ms | 3 |
| 0.4 | 0.2 | 20 ms | 50 ms | 3 |
| 0.4 | 0.1 | 20 ms | 250 ms | 0 |

Two things were going on. A container capped at 0.1 CPU gets 10 ms of every 100, and if it spends them early it is frozen for up to 90 ms, longer than the timeout. With a 20 ms period the longest freeze is 18 ms, so the API and Redis run with that. What was left was the API's own event loop: in the opening burst it is one thread verifying tokens and parsing thousands of requests, and it handled Redis's reply late even when the reply came back in time. Doubling Redis's CPU changed nothing, which is how I knew. So the timeout is 250 ms now. The price is that a Redis that is slow but up can add up to 250 ms to a purchase before the limits give up on it. A Redis that is down still fails at once.

The server is busier than my laptop, though. There the check still timed out in a drop's burst, 29 times with the API at 0.4 and 17 at 0.6, and over the seven drops from the one at 0.6 on, 4,038 purchases went through unchecked in 78 stretches, up to 336 in one. So the purchase limits don't fail open any more. While Redis doesn't answer, the API counts purchases in its own memory with the same windows, and it goes back to Redis as soon as Redis answers. That holds the limits only because production runs one API instance. With two, each would count alone and a buyer could get twice the limit while Redis is out, so a second instance would need the counts shared some other way.

The rest follows the pattern of my other projects. The production compose file publishes no ports and takes every secret from a `.env` generated on the server. A backup runs every day, `pg_dump` checked with `pg_restore --list`, and its test restores a settled drop and has the checker read both copies the same. The worker forgets demo drops settled over 30 days ago with their rows, and the 14 daily dumps keep them two weeks longer. `deploy/deploy.sh` takes a backup, fast-forwards, rebuilds, migrates, health-checks and rolls back if any of that fails. Web sits behind my shared Caddy, and the API believes `X-Forwarded-For` only from web's and the crowd's fixed addresses, so a visitor can't choose the address the limits count.

In production Redis keeps nothing on disk. In the lab I wanted the restarts and the lost AOF tail, so it is different there. The limits count a visitor's address in the name of a Redis key. Both the AOF and Redis's default RDB snapshots were on. So every address that pressed anything went to disk, and the AOF kept it until the file was rewritten. Now Redis writes neither, and its data directory is a tmpfs. An address stays only in memory, as long as the longest limit needs it. It is an hour for new accounts and 30 minutes for demo starts. The line's cap keeps it until 10 minutes after the drop ends. The API doesn't log it, and Postgres never sees it. Nothing in Redis has to outlive a restart, since Postgres holds every order. So a restart in production is the wipe I measured above. A room pauses for about 30 seconds while the polls rebuild the line, and `redis` reloads its slots from Postgres. The price is that a restart resets the limits' counts. The demo page also loses the last drop's verdict and the crowd's numbers. Its sold and held counts come back from Postgres within a second.

## What's real and what's simulated

Real: Postgres and Redis with their locking, durability and recovery, two API instances and two workers as separate processes, the kills (SIGKILL), the Redis restarts including a lost AOF tail and a wiped data directory, the 5 ms of latency added to Postgres through Toxiproxy, concurrent duplicate requests and retries, and the proof of work you solve in your own browser on the demo.

Simulated:

- **The buyers and the bots.** A load generator that follows a schedule and a model of how a person behaves: they pay, sometimes walk away, and ask again after a "not yet".
- **Payment.** A random delay and a 10% failure inside the API. No money exists anywhere.
- **Addresses in the lab.** The generator plays the edge proxy and sets `X-Forwarded-For`.
- **Time.** A hold lasts 10 seconds in the lab and 30 in the demo, where a real shop would give several minutes.
- **The crowd's proof of work.** The demo's 2,000 buyers don't solve it. Each one waits a delay drawn from my phone's solve times (E5), about a second at the median. Their line, tickets, admissions and purchase checks are the real ones.

## What I expected, and what happened

Before the first run I wrote down what I expected from each part. I revised the faults and bots lines later, each before its own experiment ran, the bots one after a smoke run. About half of it held.

| | what I expected | what happened |
|---|---|---|
| `update` | 60 to 90% of the disk's flushes a second, the same at 8, 20 and 64 connections | Right: 200 a second against about 291 flushes, at all three. Its peak fell with more connections, from 275 at 8 to 204 at 64 |
| `for_update` | within 30% of `update`, and ten times worse with 5 ms added to Postgres each way | Half right. Its peak was 12% under `update`'s, but it sustained only 100 a second against `update`'s 200, and with the 5 ms it sold out in 14.6 s against 3.9, about four times slower, not ten. I haven't traced why |
| `optimistic` | below `update` past the first step | Far below: 11 to 16 a second from 200 a second up, and it never sold out a drop |
| `naive` | oversells every time, by thousands at 10,000 buyers, least with one connection per instance | Right: 2,734 at 10,000 (the median of three), and over 1,000 even with one connection per instance |
| `redis` | several times `update`'s capacity, and losers told no ten times faster | Capacity right: it sustained 1,600 a second, eight times `update`, and reached about 3,400 in probes, while Redis alone did 49,000 claims a second. Losers heard 14 to 25 times faster at 2,500 and 5,000 buyers but only 7 times at 10,000, which I haven't traced |
| `queue` | above `update` and below `redis`, and sold out once the first 1,000 are in | Above `update` but not below `redis`: both sustained 1,600 a second, and in probes `queue` reached about 4,000 against 3,400, which I haven't traced. It sold out in 0.3 to 0.4 s, as expected |
| the room | every correct approach sells out in about the same time, with `update`'s p99 under 50 ms | Wrong on both. Each approach is let in at 0.8 of what it sustained, so the room sets each its own floor, and units coming back stretched the slower ones to up to about two and a half times theirs: 11.5 s for `update`, 26.8 for `for_update` and 24.2 for `update` at half its capacity. `queue`, whose floor is under a second at 1,280 a second, sold out in 5.1 s before any unit came back. In sessions 8 to 10, `update`'s hold p99 was 553 ms at 0.8 and 108 even at half its capacity |
| fairness with the room | under 5% of pairs out of order | Right: in every run but `naive`'s, nobody who arrived after the start got a unit while someone who arrived before them went without. Without the room, 85 to 88% of the winners had someone like that |
| faults | no invariant broken, Redis right again within a second, a worker taken over in under a second, a wipe's 503s over in under 2 s | Right, but the lost tail and the wipe only after a fix. In the first smokes Redis's free set took 2.1 to 2.8 s to match Postgres after a lost tail, and a wipe's 503s lasted 2.1 to 3.2 s, because the system's Redis clients came back about 2 s after Redis did. With Redis's address pinned, the set matched 0.3 to 0.6 s after a lost tail and a wipe gave no 503 at all |
| bots | over half the drop with every defense off, and about 38% and 1.2% with them on | With them on, right: 37.2% and 1.4%. With them off, 19.5%, since without a room the fleet presses as a stream from the start and `update` sells out in about 4 s. Under strict first-come order the fleet took 99.8%, as I expected |
| proof of work | `openssl` on one core 10 to 30 times faster than a phone | 3.5 times. The phone was a fast one, at 2.03 million hashes a second, and at 37 bytes `openssl` pays as much for each call as for the hashing, so one P-core did 7.18 million rather than tens of millions |
| expiry | a hold's lateness at p99 about the sweep interval plus 20 ms | Half right. At 1,000 ms it was 895 to 980 ms. At 50 ms it was 162 to 240 against about 70, and at the system's 200 it was 139 to 322 against about 220, since a hold that falls due during a slow tick waits for that tick and the next. With about 50 expired holds a run, the p99 is the latest one |
| logical decoding | under 5% on `update` and `queue` | Right: nothing measurable on `update`, and 4% more WAL a purchase on `queue` |
| the laptop | measurements steady within 10%, thermal drift in the first minutes, turbo off needed | Mostly wrong. The reference cell's throughput spread 2.1% and its p50 9.3%, close to the line as expected, but `fsync` spread 13.7%, there was no drift over an hour, and it passed with turbo on |

## What I'd change

The first thing is `queue` at 50,000 buyers. In 8 probe runs, with the generator and the system on 8 vCPUs each, it sold 0 of 1,000 units every time. It isn't a lock problem or a bug in the code, it's the design doing what it says. A winner's payment waits in the same client connection pool as the burst's purchases (the payments' p50 was 8.9 s), so the 10-second hold lapses before the payment gets through, about 1,900 payments a run came back too late, and the closed line never offers a returned unit again, so every unit that comes back stays unsold. The same chain in small is the 29 to 48 units left over when an API instance dies at 10,000. Behind the room that kill left none: with admissions paced at 0.8 of capacity, there is no burst for the payments to wait behind. Two fixes, each with a cost:

- **Payments on a lane of their own**, a share of each client's connections kept for payments and polls. Purchases then get fewer connections in the burst and queue longer.
- **A line that reopens for returned units**, offering a lapsed hold's unit to the next request. That breaks the promise that "sold out" is final, and it's exactly the out-of-order win the line exists to prevent. The promise would have to become "final unless a hold lapses".

Smaller ones:

- **How late expiry is (E6).** I measured how long after its deadline a hold really goes back, in three sessions of 10,000 buyers with the sweeper every 50, 200 and 1,000 ms. The median follows the interval: about 20 ms at 50, 52 to 95 ms at 200 and 400 to 510 ms at 1,000, with the sweeper busy 8 to 12%, 3 to 6% and about 1% of the time. The worst hold doesn't: 160 to 240 ms at 50 and 140 to 320 ms at 200 (each the latest of about 50 holds), because every tick over 50 ms came in a second when holds were given back, and those ticks took 140 ms at the median and up to 390. They run while the returned units are being bought again, which fits a wait for the stock row's lock, but my records can't tell that apart from the commit or the notify. Sampling Postgres's wait events in those seconds is what I'd do next.
- **Sharded stock, which I didn't build.** Before the runs I set myself a rule: split `update`'s stock row into several only if, behind the room, it sells out more than twice as slowly as the fastest correct approach. It fired, 10.5 s against `queue`'s 4.9 in the first night, 2.1 times, and 11.5 against 5.1 when E2 ran again. I left it there, because most of that gap is the rate the room lets people in at, not the row. Each approach is admitted at 0.8 of what it sustained, 160 a second for `update` and 1,280 for `queue`, so `update`'s first pass alone takes 6.25 s, and behind the room its checkout is far quieter than in the stampede, 91 ms at the median against 2.0 s. Shards would raise `update`'s capacity and with it that rate, which is what `redis` and `queue` already do, and the price is the end of the sale, where the last units sit in scattered rows and contend again. It would also be a sixth way of taking stock, with every room series to run again.
- **The baseline I hold sessions to.** Every drop session opens and closes with the same run, `update` at 10,000 buyers without the room. A session goes back if its opening run's sell-out or winners' median is more than 10% off the baseline. It also goes back if its closing run is more than 10% off its own opening. The first baseline was the first session's opening, 4,521 ms on 2026-11-17. It turned out to be the slowest of the 41 openings on the slow flush: the other 40 ran 4,016 to 4,410 ms, with a median of about 4,150. So 8 sessions came back. 5 of them were in the night of the room series. None were in the night E2 and E4 ran again. All 8 were on the fast side, 10.2 to 11.2% quicker. No closing run sent a session back. Nothing drifted within an evening. I kept the rule the same for every series, so they all compare the same way. A session sent back only costs its first four minutes. I could move the baseline to the median. Then there would be two rules for the same results. I haven't decided yet.
- **A second baseline in December.** Once the floor went back up, the first three sessions on it opened 33 to 37% faster than the baseline and came back. The rule was set on the slow flush, so it would have sent back every session on the fast one. So I started a second epoch with a new baseline, picked the same way as the first. I took the first session in it that wasn't traced and wasn't sent back. That was E2's session 16 on 2026-12-14, with a sell-out of 2,953 ms and a winners' median of 1,446 ms. Every absolute Postgres number above comes from the slow flush, at about 300 fsyncs a second. The results page keeps the two epochs apart. In this epoch one closing run did send a session back. `e4-early` is E4's limits cells run again with the fleet pressing early. In its first session, the closing run sold out 10.4% faster than the opening one.
- **One stop rule changed in the second epoch.** Six of its E2 sessions, 17 to 22, ran traced: the lab sampled Postgres's backends and logged the APIs' event-loop delay through every run. A traced session never sets a baseline. I changed the rule after session 21 and wrote it down before the next evening. Until then an opening run sent back on the slow side stopped the evening. Sessions 19 and 21 both did, and their traces showed the same cause. In the first 300 ms the whole VM stalled for 62 to 76 ms. The load generator and both APIs stopped together, though they ran on separate cores. That moved the winners' median 16 to 18%. The sell-out moved 7 to 13%. The sessions around them opened within 6% of the baseline. So now a slow send-back runs the same order again, and the evening stops at two slow ones in a row or three in all. The 10% rule itself didn't change. One more evening stopped because the Windows sampler missed two readings in a row. So a session that stops only on a sampler gap now runs again under the same number.
- **The lab's check of itself.** Before a series, E0 measures the laptop's floors and checks that nothing else is running. It failed twice on 2026-11-17, both times on one benchmark whose short window included starting and stopping a Redis container. The fix, which judges only the benchmark, is in. So is a wait of up to 3 minutes for background noise to pass before the first step, which got E5's run through when Defender was busy at its start. The fix has held since: on 2026-11-28 every step was quiet. E0 still failed, on G3's 10% rule against a read that now takes about half a millisecond, and after I gave that rule a 0.15 ms floor it passed later the same night, with no noise to wait out.

## Running it

You need Docker, Node 24 and pnpm.

```bash
pnpm install
docker compose up --build --wait
pnpm test
pnpm test:db
```

That starts Postgres on 5451, Redis on 6391, the API on 3150 and the worker on 3151, with the migrations applied by a one-off container. The database tests run against that Postgres and Redis.

`sh tools/ci.sh` is the CI: every check in a clean `node:24` container on the committed tree, then all the images built and started, the web image checked through its gate, the production compose file resolved, and the deploy and backup tests.

The lab needs the laptop quiet, and its setup check refuses to start while any container that isn't its own is running:

```bash
pnpm --filter @szechuan/lab once drop update 10000 1000
pnpm --filter @szechuan/lab once capacity redis 1600
pnpm --filter @szechuan/lab session e1b-all
pnpm --filter @szechuan/lab e0
```

`once` is a single run with the checker at the end, and `session` runs a whole series with its anchors and writes its summary to `bench/results`. Raw request records and change streams go to `bench/raw`, which git ignores.

On the server it runs with the production override, and `sh deploy/env.sh` writes the `.env` once:

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

## API at a glance

| | |
|---|---|
| `POST /sessions` | an anonymous account and its session, limited per address |
| `GET /drops/:id` | the drop and its state |
| `POST /drops/:id/room/challenge` | a proof-of-work challenge bound to the session |
| `POST /drops/:id/room/join` | solution in, signed ticket out |
| `GET /drops/:id/room/status` | position and when to ask again, or an admission, or sold out |
| `POST /drops/:id/purchase` | `Idempotency-Key`, and the admission when the room is on |
| `GET /purchase-requests/:id` | `queue` only: waits up to 5 s for the decision |
| `POST /reservations/:id/pay` | `Idempotency-Key`, the simulated payment, then confirm |
| `POST /reservations/:id/cancel` | gives the unit back |
| `POST /demo/drops`, `GET /demo/drops/current` | starts a demo drop, and reads the one that's running |

## What's where

```
apps/api              NestJS on Fastify: the API, and the worker through a second entry point
apps/web              the Next.js demo, the results page and the /pow page
packages/invariants   the checker
packages/contracts    the API's answers as types and parsers, shared by every client
packages/db           the Prisma schema and migrations
packages/pow          the proof of work: challenge, solver and check
tools/loadgen         the open-loop generator, the buyers and the bots
tools/crowd           the demo's simulated buyers, run as a service
tools/lab             the measured runs: containers, faults, quiet checks and series
bench/results         every committed session summary
deploy                deploy.sh, the backup and their tests
```
