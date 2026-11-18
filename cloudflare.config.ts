import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const worker = defineWorker({
	name: "chikitsak",
	compatibilityDate: "2026-10-01",
	compatibilityFlags: ["nodejs_compat"],
	entrypoint,
	observability: { enabled: true },
	exports: { Household: exports.durableObject({ storage: "sqlite" }) },
});

export default defineConfig({
	worker: {
		...worker,
		env: {
			OPENAI_API_KEY: bindings.secret(),
			Household: bindings.durableObject({ worker, exportName: "Household" }),
		},
	},
});
