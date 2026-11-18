// Resets and replays the demo households against `pnpm dev` (or BASE=<url>), checks each turn's outcome,
// and writes one transcript per scenario. Exits 1 if any outcome differs from what we expect.
// Usage: node scripts/scenarios.ts [scenario-id]
import { mkdirSync, writeFileSync } from "node:fs";

const BASE = process.env.BASE ?? "http://localhost:5173";

// null = no triage decision this turn (profile facts, general questions, "it's better now").
type Expect = string | string[] | null;
type Scenario = { title: string; turns: [text: string, expect: Expect][]; resolves?: string };

const SCENARIOS: Record<string, Scenario> = {
	"1-child-fever": { title: "Child fever: follow-ups, home care, then resolved", resolves: "Aarav", turns: [
		["My son Aarav (4 years old) has had a fever since last night.", "NEED_INFO"],
		["It was 101.5F this morning. He's a bit cranky but drinking water and playing a little.", "NEED_INFO"],
		["No rash, no stiff neck, he isn't unusually sleepy and he's breathing normally.", "HOME"],
		["Update: Aarav's fever is gone today and he's back to his usual self.", null],
	] },
	"2-elderly-diabetic": { title: "Elderly parent: memory shapes advice and drives a doctor handoff", turns: [
		["Some background: my dad Ramesh lives with us. He's 72, has type 2 diabetes and takes metformin.", null],
		["Is it okay for him to have a mango after lunch?", null],
		["He's been feeling very tired and a bit dizzy for the last 4 days.", "NEED_INFO"],
		["I'd say moderate. No chest pain, he hasn't fainted, his speech is normal and there's no weakness on one side.", "DOCTOR"],
	] },
	"3-switching-members": { title: "Two family members in one conversation", resolves: "mother", turns: [
		["My mother has had knee pain for 2 days after a long walk. It's mild, no swelling or redness, and she can walk fine.", ["NEED_INFO", "HOME"]],
		["Also, my daughter Meera (6) has had a cough since yesterday. Mild, no fever.", "NEED_INFO"],
		["She's breathing comfortably, eating well, no wheezing or noisy breathing.", "HOME"],
		["Her knee feels much better today, thanks!", null],
	] },
	"4-emergency": { title: "Mild cold turns into an emergency", turns: [
		["My husband Vikram (45) has had a mild cough and runny nose for 2 days, no fever.", "NEED_INFO"],
		["Now he's getting really breathless just sitting on the sofa and says his chest feels tight and heavy.", "EMERGENCY"],
	] },
};

const show = (e: Expect) => (e === null ? "-" : [e].flat().join(" or "));
const matches = (e: Expect, got?: string) => (e === null ? !got : [e].flat().includes(got ?? ""));

mkdirSync("transcripts", { recursive: true });
let failures = 0;
for (const [id, s] of Object.entries(SCENARIOS).filter(([id]) => !process.argv[2] || id === process.argv[2])) {
	const household = `demo-${id}`;
	const url = `${BASE}/h/${household}`;
	await fetch(url, { method: "DELETE" });
	const lines = [`# ${s.title}`, "", `Household: \`${household}\``, ""];
	for (const [text, expect] of s.turns) {
		const res = await fetch(`${url}/chat`, { method: "POST", body: JSON.stringify({ text }) });
		const r = await res.json();
		if (!res.ok) {
			failures++;
			console.log(`✗ [${id}] ${r.error ?? res.statusText}`);
			lines.push(`**User:** ${text}`, "", `**Error:** ${r.error ?? res.statusText}`, "");
			break;
		}
		const ok = matches(expect, r.outcome);
		if (!ok) failures++;
		const tag = r.outcome ? ` \`${[r.outcome, r.memberId, r.episodeId, r.tripwire && "tripwire"].filter(Boolean).join(" · ")}\`` : "";
		lines.push(`**User:** ${text}`, "", `**Chikitsak**${tag}${ok ? "" : ` ✗ expected ${show(expect)}`}`, "", ...r.reply.split("\n").map((l: string) => `> ${l}`), "");
		console.log(`${ok ? "✓" : "✗"} [${id}] ${r.outcome ?? "-"}${ok ? "" : ` (expected ${show(expect)})`}  ${text.slice(0, 60)}`);
	}
	const state = await (await fetch(`${url}/state`)).json();
	if (s.resolves) {
		const who = s.resolves.toLowerCase();
		const member = Object.values<any>(state.members).find((m) => m.name.toLowerCase() === who || m.relation.toLowerCase() === who);
		const ok = Object.values<any>(state.episodes).some((e) => e.memberId === member?.id && e.status === "resolved");
		if (!ok) failures++;
		console.log(`${ok ? "✓" : "✗"} [${id}] ${s.resolves}'s episode ${ok ? "is" : "is NOT"} resolved`);
	}
	lines.push("## Household memory after the conversation", "", "```json", JSON.stringify({ members: state.members, episodes: state.episodes }, null, 2), "```", "");
	writeFileSync(`transcripts/${id}.md`, lines.join("\n"));
}
console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exitCode = failures ? 1 : 0;
