import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { Chikitsak, empty, Memory } from "./memory.ts";
import { MESSAGES, type Outcome, tripwire } from "./triage.ts";

const MODEL = { provider: "openai", id: "gpt-6-luna" };
const MAX_TEXT = 2000;
const RANK: Record<Outcome, number> = { HOME: 0, NEED_INFO: 1, DOCTOR: 2, EMERGENCY: 3 };

type Reply = { reply: string; outcome?: Outcome; memberId?: string; episodeId?: string; tripwire?: boolean };
type Turn = Reply & { text: string };

// One instance per household: its own model history, memory document and turn log.
export class Household extends DurableObject<Env> {
	harness = new PiHarness({
		harness: ({ storage, context, onWake }) => {
			const models = createModels();
			models.setProvider(openaiProvider());
			const registry = createRegistry();
			registry.install(Chikitsak);
			return Harness.open(storage, { models, registry, onWake }, context);
		},
		defaults: { model: MODEL },
	});
	lifecycle = Lifecycle.install(this).use(this.harness);
	background: Promise<void> = Promise.resolve();

	async chat(text: string): Promise<Reply> {
		// A tripwire turn keeps the model running after replying; its decisions must not count as this turn's.
		await this.background;
		if (tripwire(text)) {
			this.background = this.harness.prompt(text).then(() => {}, () => {});
			return this.record(text, { reply: MESSAGES.EMERGENCY, outcome: "EMERGENCY", tripwire: true });
		}

		const before = (await this.state()).seq;
		const run = await this.harness.prompt(text);
		if (run.status === "unanswered") throw new Error(`Model run failed: ${run.reason}`);

		// The most severe decision made during this turn wins (one message can cover two people).
		const decision = (await this.state()).decisions
			.filter((d) => d.seq > before)
			.sort((a, b) => RANK[b.outcome] - RANK[a.outcome])[0];
		const said = run.text ?? "";
		const reply = decision?.outcome === "EMERGENCY" || decision?.outcome === "DOCTOR" ? MESSAGES[decision.outcome]
			: decision?.outcome === "HOME" ? `${said}\n\n${MESSAGES.HOME_FOOTER}`
			: said;
		if (decision) console.log(JSON.stringify({ event: "triage", ...decision }));
		return this.record(text, { reply, ...decision });
	}

	async state() {
		return (await (await this.harness.pi()).snapshot(Memory, BACKGROUND_CONTEXT)) ?? empty();
	}

	async turns() {
		return (await this.ctx.storage.get<Turn[]>("turns")) ?? [];
	}

	// Wipe everything, then restart the object so the harness reopens empty.
	async reset() {
		await this.background;
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
		this.ctx.abort("reset");
	}

	// Keep what the user saw, so the chat page can reopen a household.
	private async record(text: string, reply: Reply) {
		await this.ctx.storage.put("turns", [...(await this.turns()), { text, ...reply }].slice(-200));
		return reply;
	}
}

const error = (status: number, message: string) => Response.json({ error: message }, { status });

// POST /h/:id/chat · GET /h/:id/state · GET /h/:id/turns · DELETE /h/:id
export default {
	async fetch(request: Request, env: Env) {
		const [, prefix, id, action = ""] = new URL(request.url).pathname.split("/");
		if (prefix !== "h" || !id || id.length > 64) return error(404, "Not found");
		const household = env.Household.getByName(id);

		switch (`${request.method} ${action}`) {
			case "GET state":
				return Response.json(await household.state());
			case "GET turns":
				return Response.json(await household.turns());
			case "DELETE ":
				await household.reset().catch(() => {}); // abort() ends the call with an error once the wipe is done
				return new Response(null, { status: 204 });
			case "POST chat": {
				const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
				const text = typeof body?.text === "string" ? body.text.trim() : "";
				if (!text || text.length > MAX_TEXT) return error(400, `Send {"text": "..."} with 1 to ${MAX_TEXT} characters`);
				try {
					return Response.json(await household.chat(text));
				} catch (e) {
					console.error(JSON.stringify({ event: "chat_failed", household: id, error: (e as Error).message }));
					return error(502, (e as Error).message);
				}
			}
			default:
				return error(404, "Not found");
		}
	},
};
