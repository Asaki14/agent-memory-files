import { completeSimple } from "@oh-my-pi/pi-ai";
import { existsSync, readFileSync, writeSync } from "node:fs";
import { Settings, type ExtensionAPI, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { appendMemories, entriesOf, limitsOf, readMemory, splitDate } from "./memory-file";
import { guidanceInput, GUIDANCE_PROMPT, parseGuidance } from "./guidance";
import { enqueue, MAX_ATTEMPTS, release, type WorkerPayload } from "./queue";

const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

function memoryFallbacks(settings: Record<string, unknown>): string[] | undefined {
	const retry = settings.retry as { fallbackChains?: { memory?: unknown } } | undefined;
	const chain = retry?.fallbackChains?.memory;
	return Array.isArray(chain) ? chain.filter((selector): selector is string => typeof selector === "string") : undefined;
}

export async function completeMemory(ctx: ExtensionContext, systemPrompt: string, input: string): Promise<string> {
	const settings = Settings.instance;
	const sessionId = ctx.sessionManager.getSessionId();
	const fallbacks = memoryFallbacks(settings.getProjectSettings()) ?? memoryFallbacks(settings.getGlobalSettings()) ?? ["@smol"];
	const attempted = new Set<string>();
	const failures: string[] = [];
	for (const selector of ["@memory", ...fallbacks]) {
		const model = ctx.models.resolve(selector);
		if (!model) continue;
		if (model.api === "local-inference" || model.provider === "ollama" || model.provider === "lmstudio") continue;
		const route = `${model.provider}/${model.id}:${model.baseUrl}`;
		if (attempted.has(route)) continue;
		attempted.add(route);
		try {
			if (!await ctx.modelRegistry.getApiKey(model, sessionId)) continue;
			const configured = selector.startsWith("@") ? settings.getModelRole(selector.slice(1)) ?? selector : selector;
			const level = configured.split(":").at(-1);
			let index = REASONING_EFFORTS.findIndex(effort => effort === level);
			const supported = model.thinking?.efforts;
			let reasoning = model.reasoning && index >= 0 ? supported?.[0] : undefined;
			if (supported) {
				for (; index >= 0 && model.reasoning; index--) {
					if (supported.includes(REASONING_EFFORTS[index])) {
						reasoning = REASONING_EFFORTS[index];
						break;
					}
				}
			}
			const response = await completeSimple(model, {
				systemPrompt: [systemPrompt], messages: [{ role: "user", content: input, timestamp: Date.now() }],
			}, {
				apiKey: ctx.modelRegistry.resolver(model, sessionId), sessionId,
				reasoning,
				disableReasoning: level === "off" ? true : undefined,
			});
			if (response.stopReason !== "stop") {
				throw new Error(`${response.stopReason}${response.errorMessage ? `: ${response.errorMessage}` : ""}`);
			}
			const text = response.content.filter(block => block.type === "text").map(block => block.text).join("\n");
			if (!text.trim()) throw new Error("memory model returned an empty response.");
			return text;
		} catch (error) {
			failures.push(`${model.provider}/${model.id}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (failures.length) throw new Error(`All memory models failed:\n${failures.join("\n")}`);
	throw new Error("No remote model is available for the memory role; local models are not used and nothing was saved.");
}


export default function memoryWorker(pi: ExtensionAPI): void {
 pi.on("session_start", async (_event, ctx) => {
  let payload: WorkerPayload | undefined;
  try {
   payload = JSON.parse(readFileSync(3, "utf8")) as WorkerPayload;
   const { job } = payload;
   const global = entriesOf(readMemory(job.global.path));
   const project = entriesOf(readMemory(job.project.path));
   const inherited = (job.projectAncestors ?? []).flatMap(scope => entriesOf(readMemory(scope.path)));
   const input = guidanceInput(job.conversation, {
    global, project: project.concat(inherited),
    globalRoom: Math.max(0, limitsOf(job.global).entries - global.length),
    projectRoom: Math.max(0, limitsOf(job.project).entries - project.length),
   });
   let stored = 0;
   const rejected: string[] = [];
   if (input !== undefined) {
    const facts = parseGuidance(await completeMemory(ctx, GUIDANCE_PROMPT, input), job.conversation, reason => rejected.push(reason));
    // /delete triggers extraction on the session switch, then removes the transcript long before the model replies.
    if (job.sessionFile === undefined || existsSync(job.sessionFile)) {
     const inheritedText = new Set(inherited.map(entry => splitDate(entry).text));
     for (const scope of [job.global, job.project]) {
      const contents = facts.filter(fact =>
       scope.global ? fact.scope === "global" : fact.scope === "project" && !inheritedText.has(fact.content)).map(fact => fact.content);
      const full = appendMemories(scope, contents);
      stored += contents.length - full.length;
      for (const content of full) rejected.push(`${scope.global ? "Global" : "Project"} memory is full: ${content}`);
     }
    }
   }
   release(payload.claimed);
   writeSync(2, JSON.stringify({ event: "memory_session_retained", sessionId: job.sessionId, stored,
    ...(rejected.length ? { rejected } : {}), ...(payload.attempts ? { attempt: payload.attempts + 1 } : {}) }) + "\n");
   process.exit(0);
  } catch (error) {
   const message = error instanceof Error ? error.message : String(error);
   let event = "memory_session_failed";
   if (payload) {
    const attempts = payload.attempts + 1;
    // Requeue before releasing the claim so a crash between the two never loses the job.
    if (attempts < MAX_ATTEMPTS) { enqueue(payload.queueDir, payload.job, attempts); event = "memory_session_requeued"; }
    else event = "memory_session_abandoned";
    release(payload.claimed);
   }
   writeSync(2, JSON.stringify({ event, sessionId: payload?.job.sessionId, error: message }) + "\n");
   process.exit(1);
  }
 });
}
