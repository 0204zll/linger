# Proactive Another Me

**It decides what deserves your attention, and every "thanks" or "not now"
shapes what it does next.**

![An animation of Another Me reaching out on its own: an email from Acme asking for a revised quote is set to follow up later and comes back as a reminder on Wednesday; you say client replies should come right away, and that night it learns "Client replies → Tell me right away". A late-evening standup change is told at once, you say late meeting changes can wait, and that night it learns "Meeting changes, after 9 PM → Follow up in the morning". Acme's next reply then comes at once, and a Sunday-night design review change waits until Monday morning, each by the rule it learned](../assets/feature-proactive.gif)

Another Me watches your inbox and calendar, decides what deserves your
attention, and reaches out on its own. When you push back with "tell me sooner"
or "not at this hour", it learns from that each night, and once you name the
kind of thing, it handles that kind your way from then on. Your rules stay on
your machine, with the rest of your memory.

## Decision

Another Me judges each window or event in a run of its own, with the general
rules, the user's learned rules and the open follow-up items, and acts on the
result. App events that arrive within a minute of the first one, such as a
mail and a calendar change about the same meeting, share one run.

| Stage           | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Input           | The chat with Another Me in windows of 20 messages; Gmail and Outlook inboxes, Google and Outlook Calendar changes and Slack mentions, polled every 10 minutes on one shared schedule per Room (except multi-channel Slack workspaces, which rotate across channels on their own sub-interval)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Apps            | From 22:00 to 08:00, non-urgent app events are only recorded and wait until 08:00; explicitly urgent events and cancellations of timed meetings with a provider-reported start before 08:00 wake immediately, while all-day cancellations and cancellations without a start time wait until 08:00 unless explicitly urgent; one item in one state is judged once a day                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Delivery        | Waits until the chat has been quiet for 3 minutes; an app event, even an urgent one, also waits 1 minute for related events; urgent wakes run on their own ahead of ordinary due wakes without flushing deferred overnight events, which batch at 08:00                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Tell now        | Another Me checks the facts that may have changed, then sends one short message: the point, the facts, the next step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Prepare         | For an interview, a first meeting, a talk or pitch (including an internal meeting where you present or decide), or one with an investor, client or partner, Another Me first looks through your notes, recordings, mail and the web; a few points go in the reminder, more go into a prep document it links, and a pitch without a deck gets a short one. The preparation Routine carries who the material is for and what they need it for, so documents and decks fit either your own preparation or the audience you will share them with. Work it hands to a background Task stays out of the running-Task indicator and arrives only with the reminder, as a file or document card. For a promised deliverable, it prepares a draft or outline for you to review and marks missing inputs. For a multi-day or multi-city trip with several arrangements still open, an early preparation Routine creates a travel document for your choices and itinerary, carries your dates, preferences and budget, and passes its document ID to later preparation Routines for updates. Missing details are marked without blocking the rest. For a trip, the reminder the day before also covers the connection and getting from the airport at that hour, and a cancelled or long-delayed flight comes with the refund or compensation the rules allow |
| Follow up later | A follow-up item with scheduled checks, recorded without a message                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Stay silent     | The run ends without a reply                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

A due reminder still arrives when its lookup adds nothing. A monitoring check stays silent unless something relevant changed or action is now due.

Conversation and event reviews preview up to 100 open Tracking Items, giving
priority to the nearest dates on either side of now. When the count or text
budget cuts the list short, Another Me is prompted to check further pages
before ruling out a match. Nightly planning splits long batches between
items and checks each ID again when the Room is quiet.

The Human's request determines when to stop. A one-time reminder ends on
successful delivery. A requested debrief already covered by the Human needs
no further prompt. A requested result stays open through partial progress.
For an important deadline, check while action is possible and again at the
promised time. Keep an overdue date until a new date is confirmed. Use a
separate Routine for a retry, and explain a consequential delay once.
Schedule Routines outside 22:00–08:00 in the Human's local time unless
the matter is urgent or the Human requested that time.

The open-item preview stays short. The full list includes `notified_message_ids`
in send order. Another Me checks relevant earlier messages when a repeated
trigger, a delay or an outcome depends on what it already said. Each send
explicitly names the open items it reports. The message and its links commit
together. Retrying the same operation preserves one entry per item. Ordinary
chat and silent checks add nothing. A sent message alone establishes neither
acknowledgment nor the requested outcome. Earlier sends may be unavailable
or predate tracking, so check current evidence before repeating a reminder.

Closing a matter withdraws its Routines and undelivered single-item wakes
immediately. Pending plans recheck each item and skip closed ones. A send
that explicitly names a closed item fails before publication. Another Me
should recheck the matter before reporting delayed work. Closing the item
does not interrupt a running Task or retract unlinked messages already in
progress. Withdrawing a Pocket Note removes its item. Nightly maintenance
reviews idle items after three months and keeps completion evidence for
three months from closure.

## Rolling upgrades

TeamHub processes consume the same River `proactive.quiet_wake` jobs. Any
wake can deliver the entire Room queue. A legacy consumer can publish an
old plan snapshot even when the producer is current. HTTP routing alone
cannot isolate consumers.

**Worker cutover.** Pause nightly Memory cleanup and plan producers. Stop
all outgoing TeamHub workers gracefully, disable restarts and verify zero
old replicas in the deployment system. Run this read-only gate against the
target database from the repository root. Abort the switch on any error.
A database check alone cannot detect an idle worker that can reconnect.

```sh
psql -X -v rollback=false -f apps/teamhub/scripts/check-quiet-wake-cutover.sql
```

After the gate passes, apply the tracking migrations and start only current
TeamHub workers. They recheck both legacy and current pending plans.
Resume producers and cleanup. New Memory sends `prune: false` with a
closed-only header. Legacy servers ignore the header. New TeamHub limits
both cleanup formats to old completions.

**Rollback.** Pause producers and cleanup first. Keep current workers
running until all pending plans have been processed. Stop the workers as
above. Run the same command with `-v rollback=true` before starting any
legacy worker. If plans remain, keep legacy workers stopped and drain
with current workers, then repeat the gate. Keep the additive migrations
in place. Keep nightly cleanup paused whenever legacy Memory could write
to legacy TeamHub, which deletes overdue open items.

Memory requests plans for changed open items after the ordinary writes.
If a batch fails, Memory still requests plans for the earlier committed
batches before reporting the write error. Planning failures leave saved
cancellations in effect. Idle review has a separate request. A legacy
replica that rejects it leaves those items open until a later review.
TeamHub rebuilds pending plans without IDs from the owner's current open
items at delivery and drops the plan if none remain.

Another Me checks the local command schema and the current item's
`notified_message_ids` field before adding optional message links.
If either side lacks support, the ordinary command remains available.
Only linked sends accumulate IDs. Missing history may omit earlier sends.
Keep the same operation ID and payload when recovering an unknown outcome.
Never drop a link to bypass a conflict.

## Learning rules

Each night, a model reads every message Another Me sent on its own with the 20
messages after it; a reply about how to be told becomes a clue, and clues of
the same kind become a rule.

| Reply                                              | Kept as                                                                                          |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| "Would have been good to hear this directly"       | Clue: Tell now                                                                                   |
| "From now on, tell me this kind directly"          | Rule: Tell now                                                                                   |
| "No need to push this"                             | Clue: Stay silent                                                                                |
| "Don't remind me now, but keep track of this kind" | Rule: Follow up later                                                                            |
| "Don't remind me about this kind"                  | Rule: Stay silent                                                                                |
| "Too late at night for this"                       | For a matter that needs follow-up: Follow up later in that time window, never straight to silent |
| "Great paper", "done", agreement, or no reply      | Nothing                                                                                          |

![An animation of what Another Me learns from your replies: on Wed, Oct 28 you answer the AWS invoice reminder with "I'd rather have heard when it arrived", and that night it becomes a clue for vendor invoices, Tell now; on Wed, Nov 4 you answer the Figma invoice reminder with "Again, should have pinged me when it came", and that night a second clue of the same kind arrives and both leave the pool as one rule, "Vendor invoices → Tell now"](../assets/feature-proactive-learn.gif)

## Applying what was learned

The learned rules are part of what Another Me reads before it judges a chat
window or an app event; clues are left out.
