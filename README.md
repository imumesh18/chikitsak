# Chikitsak

A reference implementation of a long-term family health assistant, built as a small agent loop on Cloudflare Durable Objects.

One agent per household remembers who is who, tracks each illness as its own episode, asks focused follow-up questions, and escalates with fixed messages when it should. It is about 300 lines of TypeScript and is meant to be read in one sitting.

**The model talks and extracts. Code decides.** The LLM does what it is good at: empathy, asking the next useful question, and working out that "her knee" means the grandmother. A plain function makes every safety call, and the escalation replies are constants the model never writes.

> Not medical advice. The triage rules are illustrative and need clinical review before any real use.

## Stack

- [Cloudflare Workers](https://developers.cloudflare.com/workers/) and [Durable Objects](https://developers.cloudflare.com/durable-objects/), with the [`cf` CLI](https://developers.cloudflare.com/cf/)
- [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) for the agent loop, through the [Agents SDK](https://developers.cloudflare.com/agents/) `PiHarness`
- OpenAI `gpt-6-luna` through `pi-ai`

## Run it

```bash
pnpm install
cp .dev.vars.example .dev.vars   # add your OPENAI_API_KEY
pnpm dev                         # chat page at http://localhost:5173
pnpm scenarios                   # in another terminal: replays the four scenarios, rewrites transcripts/
```

## How one turn works

Example: *"Mom's knee pain is getting worse."*

```
 Client ──1. POST /h/smith/chat──▶ Worker ──2. getByName("smith")──┐
                                                                   ▼
 ┌─ Household · Durable Object (one per family) ──────────────────────────────────────┐
 │                                                                                     │
 │  chat() ──3. prompt──▶ PiHarness ◀──4. model turn──▶ OpenAI                         │
 │    ▲                      │                                                         │
 │    │                      5. update_case(member: mom, episode: mom-2, worsening)    │
 │    │                      ▼                                                         │
 │    │                  update_case ──6. triage(member, episode)──▶ DOCTOR            │
 │    │                      │          (age 68 + worsening; run ends here)            │
 │    │                      7. write                                                  │
 │    │                      ▼                                                         │
 │    │   Memory · Pi Durable document in the object's SQLite                          │
 │    │   ┌────────────┬───────────────┬──────────────────────────┬────────────┐       │
 │    │   │ episode    │ member        │ facts                    │ outcome    │       │
 │    │   ├────────────┼───────────────┼──────────────────────────┼────────────┤       │
 │    │   │ aarav-1    │ Aarav, 4      │ fever 38.6 °C, 1 day     │ home care  │       │
 │    │   │ mom-2      │ Mother, 68    │ knee pain, worsening     │ DOCTOR  ◀  │       │
 │    │   │ meera-3    │ Meera, 6      │ cough                    │ resolved   │       │
 │    │   └────────────┴───────────────┴──────────────────────────┴────────────┘       │
 │    └──8. newest decisions, most severe wins → fixed DOCTOR message                  │
 └─────────────────────────────────────────────────────────────────────────────────────┘
```

1. Each turn, the system prompt carries the household memory: members, open episodes and recent notes.
2. When the user reports symptoms, the model calls `update_case` with the member, the episode (an existing id or `"new"`) and structured facts.
3. The tool saves to memory and runs `triage()`, a pure function that returns one of four outcomes:

| Outcome | When | What the user gets |
|---|---|---|
| EMERGENCY | Any red flag from a fixed list | Fixed message: call emergency services. The run ends at once. |
| DOCTOR | Severe, worsening, long duration, very high fever, infant with fever, age 65+, pregnancy, a chronic condition from memory, or the model asks | Fixed handoff message. The run ends at once. |
| NEED_INFO | Complaint, duration, severity, temperature (if fever) or warning-sign screen still missing | The model asks only for what is missing |
| HOME | Everything gathered, no rule fired | The model's home-care advice plus a fixed safety footer |

4. `chat()` reads the decisions made during this turn (those numbered above the counter it saw before the run), picks the most severe, and swaps in the fixed text where required.

## Design decisions

- **One Durable Object per household.** Telling family members apart needs all of them in one context. A Durable Object handles one request at a time, so two parents typing at once cannot corrupt memory.
- **Memory is a Pi Durable document**, stored in the same SQLite as the transcript and written atomically. A family is small, so the whole state fits in the prompt and no retrieval is needed. Pi compacts the chat; the document is the source of truth.
- **One tool records and triages.** Triage runs every time facts change, so the model cannot record a red flag and forget to act on it.
- **The model can raise the outcome, never lower it.** It may set `wants_doctor`, but nothing lets it override a rule. Escalation is sticky per episode.
- **Fixed text through `terminate`.** On EMERGENCY or DOCTOR the tool ends the run, so the model never gets a turn to paraphrase.
- **Keyword backstop.** A regex with a negation check catches "collapsed", "unresponsive" and the like even if the model misses them. It replies EMERGENCY at once and still records the message.
- **Episodes go stale.** An episode with no update for 14 days drops out of the prompt.
- **Crash-safe.** Pi Durable checkpoints each step, and `update_case` is a keyed upsert marked `replay: "safe"`.
- **Defensive edges.** The Worker validates the method and body (1 to 2,000 characters) and returns JSON errors. The tool schema bounds ages, temperatures and member ids, and the tool refuses to attach an update to another member's episode. Triage decisions and failed runs are logged as JSON.

## Extending it

New capabilities are Pi extensions (tools, prompt sections, hooks) installed next to `chikitsak`. `doctorRules` is an array, and the outcome is always the most severe one, so plug-ins can make the system more cautious, never less.

| Capability | Plugs in as |
|---|---|
| Lab report analysis | A tool that saves report values as episode facts, plus a rule such as `HbA1c > 9 → DOCTOR` |
| Knowledge base | A `search_guidelines` tool over Vectorize or AI Search, plus a prompt section on when to cite it |
| Telemedicine | An `afterRun` hook that posts the case to a provider on DOCTOR |
| Proactive check-ins | A scheduled Pi task: "ask about Aarav's fever in 12 hours" |

The longer-term product direction is in [PRODUCT.md](PRODUCT.md).

## Files

| File | What |
|---|---|
| [`src/triage.ts`](src/triage.ts) | Fixed messages, red flags, doctor rules, missing-info check, keyword backstop |
| [`src/memory.ts`](src/memory.ts) | Memory document, system prompt, `update_case` tool, the `chikitsak` extension |
| [`src/index.ts`](src/index.ts) | Worker routes, Household Durable Object, reply gate |
| [`index.html`](index.html) | Chat page with outcome tags and a memory panel |
| [`scripts/scenarios.ts`](scripts/scenarios.ts) | Replays the scenarios, checks each outcome, writes `transcripts/` |

## Scenarios

| Transcript | Shows |
|---|---|
| [1-child-fever](transcripts/1-child-fever.md) | Follow-up questions → HOME → "fever's gone" resolves the same episode |
| [2-elderly-diabetic](transcripts/2-elderly-diabetic.md) | Profile saved first; a diet question answered using the remembered diabetes; later symptoms plus age and diabetes from memory → DOCTOR |
| [3-switching-members](transcripts/3-switching-members.md) | Mother and daughter in one chat; "her knee" resolves only the mother's episode |
| [4-emergency](transcripts/4-emergency.md) | Mild cold, then breathlessness and chest tightness → EMERGENCY |

## Limits

- No auth: anyone who knows a household id can read it. A real deployment needs sign-in in front of `/h/*`.
- Replies are not streamed.
- The model sometimes asks an odd warning-sign question. The rules, not the model, decide outcomes.
