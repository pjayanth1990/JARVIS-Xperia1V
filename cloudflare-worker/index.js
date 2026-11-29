const MODEL = "@cf/zai-org/glm-4.7-flash";
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const MAX_MESSAGES = 10;
const MAX_CONTENT = 2000;
const MAX_PLAN_STEPS = 8;
const PLAN_CAPABILITIES = new Set([
  "assistant.answer", "weather.current", "weather.forecast", "image.generate"
]);

function json(data, status = 200, origin = "*") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "Authorization,Content-Type",
      "cache-control": "no-store"
    }
  });
}
function cors(request) {
  return {
    "access-control-allow-origin": request.headers.get("Origin") || "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "Authorization,Content-Type",
    "access-control-max-age": "86400"
  };
}
function authorized(request, env) {
  const expected = env.JARVIS_CLIENT_TOKEN;
  return typeof expected === "string" && expected.length > 0 &&
    (request.headers.get("Authorization") || "") === `Bearer ${expected}`;
}
async function readJson(request) {
  try { return await request.json(); } catch { return null; }
}
function validMessages(value) {
  return Array.isArray(value) && value.length >= 1 &&
    value.slice(-MAX_MESSAGES).every(m =>
      m && ["system", "user", "assistant"].includes(m.role) &&
      typeof m.content === "string" && m.content.trim().length > 0 &&
      m.content.length <= MAX_CONTENT
    );
}
function extractModelText(result) {
  if (typeof result === "string") return result;
  if (result && typeof result.response === "string") return result.response;
  if (result && typeof result.output_text === "string") return result.output_text;
  if (result && Array.isArray(result.choices)) {
    const content = result.choices[0]?.message?.content;
    if (typeof content === "string") return content;
  }
  return "";
}
function parseModelJson(text) {
  const cleaned = text.trim().replace(/^`{3}(?:json)?\s*/i, "").replace(/\s*`{3}$/i, "");
  const start = cleaned.indexOf("{"), end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("Model did not return JSON");
  return JSON.parse(cleaned.slice(start, end + 1));
}
function parseIntent(text) {
  const parsed = parseModelJson(text);
  const allowed = new Set(["weather", "image_generate", "image_edit", "navigation", "clarify", "general"]);
  const intent = allowed.has(parsed.intent) ? parsed.intent : "clarify";
  const confidence = Number.isFinite(Number(parsed.confidence))
    ? Math.max(0, Math.min(1, Number(parsed.confidence))) : 0;
  const entities = parsed.entities && typeof parsed.entities === "object" && !Array.isArray(parsed.entities)
    ? parsed.entities : {};
  return {
    intent, confidence, entities,
    clarification: typeof parsed.clarification === "string" ? parsed.clarification.slice(0, 500) : ""
  };
}

/** Validate model-generated plans as untrusted input before they reach Android. */
export function validatePlan(candidate, requestId) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new Error("plan_not_object");
  }
  if (typeof candidate.summary !== "string" || !candidate.summary.trim() || candidate.summary.length > 500) {
    throw new Error("invalid_plan_summary");
  }
  const needsUserInput = candidate.needsUserInput === true;
  const clarification = typeof candidate.clarification === "string" ? candidate.clarification.slice(0, 500) : "";
  if (needsUserInput) {
    if (!clarification.trim()) throw new Error("missing_clarification");
    return {
      schemaVersion: "1.0", requestId, taskId: crypto.randomUUID(),
      summary: candidate.summary.trim(), needsUserInput: true, clarification, steps: []
    };
  }
  if (!Array.isArray(candidate.steps) || candidate.steps.length < 1 ||
      candidate.steps.length > MAX_PLAN_STEPS) throw new Error("invalid_step_count");

  const ids = new Set();
  const steps = candidate.steps.map((step, index) => {
    if (!step || typeof step !== "object" || Array.isArray(step)) throw new Error("invalid_step");
    const stepId = typeof step.stepId === "string" ? step.stepId : "";
    if (!/^[a-zA-Z0-9_-]{1,48}$/.test(stepId) || ids.has(stepId)) throw new Error("invalid_step_id");
    ids.add(stepId);
    if (!PLAN_CAPABILITIES.has(step.capability)) throw new Error("unsupported_capability");
    const input = step.input && typeof step.input === "object" && !Array.isArray(step.input) ? step.input : {};
    const safeInput = {};
    for (const [key, value] of Object.entries(input)) {
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(key) ||
          typeof value !== "string" || value.length > 1000) throw new Error("invalid_step_input");
      safeInput[key] = value;
    }
    const dependsOn = Array.isArray(step.dependsOn) ? step.dependsOn : [];
    if (dependsOn.some(dep => typeof dep !== "string" || dep === stepId)) throw new Error("invalid_dependency");
    return {
      stepId, capability: step.capability, input: safeInput,
      dependsOn: [...new Set(dependsOn)],
      requiresApproval: step.requiresApproval === true
    };
  });
  const byId = new Map(steps.map(step => [step.stepId, step]));
  for (const step of steps) {
    if (step.dependsOn.some(dep => !byId.has(dep))) throw new Error("unknown_dependency");
  }
  const visiting = new Set(), visited = new Set();
  function visit(id) {
    if (visiting.has(id)) throw new Error("dependency_cycle");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of byId.get(id).dependsOn) visit(dep);
    visiting.delete(id); visited.add(id);
  }
  for (const step of steps) visit(step.stepId);
  return {
    schemaVersion: "1.0", requestId, taskId: crypto.randomUUID(),
    summary: candidate.summary.trim(), needsUserInput: false,
    clarification: "", steps
  };
}

async function handlePlan(request, env) {
  const body = await readJson(request);
  if (!body || typeof body.input !== "string" || !body.input.trim() ||
      body.input.length > MAX_CONTENT || !validMessages(body.messages) ||
      typeof body.requestId !== "string" || body.requestId.length > 80) {
    return json({ error: "Invalid planner input" }, 400, request.headers.get("Origin") || "*");
  }
  if (!env.AI || typeof env.AI.run !== "function") {
    return json({ error: "Cloudflare AI binding is not configured" }, 500, request.headers.get("Origin") || "*");
  }
  const instruction = `Create a safe executable plan for JARVIS from the latest request. Return ONLY JSON with keys summary, needsUserInput, clarification, steps. Each step has stepId, capability, input (string-to-string object), dependsOn (array of step IDs), requiresApproval (boolean). Maximum 8 steps. Allowed capabilities ONLY: assistant.answer, weather.current, weather.forecast, image.generate. Use the smallest useful plan; do not create fake actions or claim unavailable abilities. Use assistant.answer for ordinary knowledge, conversation, writing and calculations. Use weather.current or weather.forecast only when the user explicitly asks for weather. Use image.generate only when the user asks to create an image. If essential details are missing, set needsUserInput=true, provide a concise clarification, and return an empty steps array. Dependencies must reference earlier or otherwise included step IDs and form an acyclic graph. Put capability-specific arguments in input. Never request device location; use only a place explicitly provided by the user. The latest request is: ${body.input}`;
  try {
    const messages = body.messages.slice(-MAX_MESSAGES).map(m => ({
      role: m.role, content: m.content.slice(0, MAX_CONTENT)
    }));
    messages.push({ role: "user", content: instruction });
    const result = await env.AI.run(MODEL, { messages, temperature: 0.1, max_tokens: 1000 });
    const raw = extractModelText(result);
    if (!raw) throw new Error("Empty planner response");
    const plan = validatePlan(parseModelJson(raw), body.requestId);
    return json({ plan }, 200, request.headers.get("Origin") || "*");
  } catch (error) {
    return json({ error: "Plan generation failed", detail: String(error?.message || error).slice(0, 200) },
      502, request.headers.get("Origin") || "*");
  }
}

async function handleIntent(request, env) {
  const body = await readJson(request);
  if (!body || typeof body.input !== "string" || !body.input.trim() ||
      body.input.length > MAX_CONTENT || !validMessages(body.messages)) {
    return json({ error: "Invalid input or messages" }, 400, request.headers.get("Origin") || "*");
  }
  if (!env.AI || typeof env.AI.run !== "function") {
    return json({ error: "Cloudflare AI binding is not configured" }, 500, request.headers.get("Origin") || "*");
  }
  const instruction = `Classify the latest user request for JARVIS. Return ONLY one JSON object with keys: intent, confidence (0 to 1), entities (object), clarification (string).
Allowed intent values: weather, image_generate, image_edit, navigation, clarify, general.
Use weather only when the user asks about weather/forecast/temperature/rain; put the place in entities.city.
Use image_generate for creating a new image; put the requested visual description in entities.prompt.
Use image_edit when the user wants to modify an existing image.
Use navigation for directions, routes, nearby places or travel.
Use general for ordinary knowledge, conversation, writing, calculations and all other requests that do not require a special capability.
Use clarify only when the request is genuinely ambiguous and cannot reasonably be handled as general.
Do not treat a bare city name as a weather request unless the preceding messages establish that topic.
Respect recent conversation context and short follow-up answers.
Latest user input: ${body.input}`;
  try {
    const messages = body.messages.slice(-MAX_MESSAGES).map(m => ({
      role: m.role, content: m.content.slice(0, MAX_CONTENT)
    }));
    messages.push({ role: "user", content: instruction });
    const result = await env.AI.run(MODEL, { messages, temperature: 0.1, max_tokens: 400 });
    const text = extractModelText(result);
    if (!text) throw new Error("Empty model response");
    return json(parseIntent(text), 200, request.headers.get("Origin") || "*");
  } catch (error) {
    return json({ error: "Intent classification failed", detail: String(error?.message || error).slice(0, 300) },
      502, request.headers.get("Origin") || "*");
  }
}
async function handleChat(request, env) {
  const body = await readJson(request);
  if (!body || !validMessages(body.messages)) return json({ error: "Invalid messages" }, 400, request.headers.get("Origin") || "*");
  if (!env.AI || typeof env.AI.run !== "function") return json({ error: "Cloudflare AI binding is not configured" }, 500, request.headers.get("Origin") || "*");
  try {
    const messages = body.messages.slice(-MAX_MESSAGES).map(m => ({ role: m.role, content: m.content.slice(0, MAX_CONTENT) }));
    const result = await env.AI.run(MODEL, { messages, max_tokens: 1200 });
    const reply = extractModelText(result).trim();
    if (!reply) throw new Error("Empty AI response");
    return json({ reply }, 200, request.headers.get("Origin") || "*");
  } catch (error) {
    return json({ error: "AI request failed", detail: String(error?.message || error).slice(0, 300) }, 502, request.headers.get("Origin") || "*");
  }
}
async function handleImage(request, env) {
  const body = await readJson(request);
  if (!body || typeof body.prompt !== "string" || !body.prompt.trim() || body.prompt.length > 2048) {
    return json({ error: "Invalid image prompt" }, 400, request.headers.get("Origin") || "*");
  }
  if (!env.AI || typeof env.AI.run !== "function") return json({ error: "Cloudflare AI binding is not configured" }, 500, request.headers.get("Origin") || "*");
  try {
    const result = await env.AI.run(IMAGE_MODEL, { prompt: body.prompt.trim(), steps: 4 });
    let bytes = result && result.image ? result.image : result;
    if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
    if (ArrayBuffer.isView(bytes)) {
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return json({ status: "success", mime_type: "image/jpeg", image_base64: btoa(binary) }, 200, request.headers.get("Origin") || "*");
    }
    if (typeof bytes === "string" && bytes.length > 0) {
      return json({ status: "success", mime_type: "image/jpeg", image_base64: bytes }, 200, request.headers.get("Origin") || "*");
    }
    throw new Error("FLUX returned no image");
  } catch (error) {
    return json({ error: "Image generation failed", detail: String(error?.message || error).slice(0, 300) }, 502, request.headers.get("Origin") || "*");
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) });
    if (request.method === "GET" && url.pathname === "/") {
      return json({ status: "JARVIS backend online", text_ai: "Cloudflare Workers AI",
        image_ai: "Cloudflare FLUX.1 schnell", intent_ai: "Cloudflare Workers AI",
        planner: "JARVIS multi-step planner v1" }, 200, request.headers.get("Origin") || "*");
    }
    if (!["/chat", "/image", "/intent", "/plan"].includes(url.pathname)) {
      return json({ error: "Not found" }, 404, request.headers.get("Origin") || "*");
    }
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, request.headers.get("Origin") || "*");
    if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, request.headers.get("Origin") || "*");
    if (url.pathname === "/chat") return handleChat(request, env);
    if (url.pathname === "/image") return handleImage(request, env);
    if (url.pathname === "/plan") return handlePlan(request, env);
    return handleIntent(request, env);
  }
};
