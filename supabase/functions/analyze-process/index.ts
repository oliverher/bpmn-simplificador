import { createClient } from "npm:@supabase/supabase-js@2";
import { buildBpmnXml, computeGraphMetrics, sanitizeGraph, type BpmnGraph } from "../_shared/bpmn-builder.ts";

// A chave fica só nos secrets da função; o navegador nunca a vê.
const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY");
const MODEL = Deno.env.get("GEMINI_MODEL") || "gemini-3.5-flash-lite";
/** Teto de pedidos à IA por dia (somando todos os visitantes). */
const LIMITE_DIARIO = Number(Deno.env.get("LIMITE_DIARIO")) || 40;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const graphSchema = {
  type: "object",
  properties: {
    process_name: { type: "string" },
    lanes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
        },
        required: ["id", "name"],
      },
    },
    elements: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          type: {
            type: "string",
            enum: ["startEvent", "endEvent", "task", "userTask", "serviceTask", "exclusiveGateway", "parallelGateway"],
          },
          name: { type: "string" },
          lane: { type: "string" },
        },
        required: ["id", "type", "name", "lane"],
      },
    },
    flows: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          source: { type: "string" },
          target: { type: "string" },
          name: { type: "string" },
        },
        required: ["id", "source", "target"],
      },
    },
  },
  required: ["process_name", "lanes", "elements", "flows"],
};

const MODELING_RULES = `Boas práticas de modelagem BPMN 2.0 (siga TODAS):
- IDs únicos, curtos, sem espaços/acentos (ex: "start1", "task_analise", "gw_aprovado"). Todo elemento pertence a uma lane existente; todo flow referencia ids existentes.
- Exatamente UM evento de início (nome = gatilho, ex: "Solicitação recebida") e um evento de fim para CADA desfecho distinto (nome = resultado, ex: "Férias autorizadas", "Solicitação negada").
- Atividades: nome no formato verbo no infinitivo + objeto, até 5 palavras (ex: "Analisar solicitação"). Use "userTask" para trabalho humano em sistema, "serviceTask" para etapas automáticas/sistêmicas e "task" nos demais casos.
- Cada atividade tem EXATAMENTE 1 fluxo de entrada e 1 de saída. Divisões e junções de fluxo SÓ podem ser feitas com gateways (nunca duas saídas saindo de uma atividade).
- Gateway exclusivo (decisão): nome em forma de pergunta (ex: "Documentos completos?"), 2+ saídas, TODAS com rótulo da resposta ("Sim"/"Não", "Aprovado"/"Reprovado"). Gateway paralelo apenas para atividades realmente simultâneas, sempre fechado por outro gateway paralelo.
- Retrabalho (voltar a etapa anterior) só através de um gateway exclusivo com saída rotulada. Sem ciclos infinitos.
- Todo elemento deve estar no caminho entre o início e algum fim: sem elementos soltos, sem fluxos sem destino.
- Cada raia representa um ator/setor responsável (nome curto, ex: "Servidor", "Gerente", "Sistema"); não crie raias sem atividades.
- Mantenha o diagrama legível: no máximo ~20 elementos no as-is; nomes curtos.
- Todos os textos em português.
- Em qualquer texto explicativo (resumo, problemas, melhorias), refira-se às etapas pelo NOME em linguagem natural (ex: "a coleta biométrica"), NUNCA por ids técnicos como "task_x" ou "gw_y".`;

interface RequestBody {
  /** "transcribe": só lê as imagens e devolve o texto; padrão: análise completa. */
  mode?: "analyze" | "transcribe";
  inputType: "process_name" | "activities_list";
  input: string;
  department?: string;
  actors?: string;
  constraintsNotes?: string;
  images?: { media_type: string; data: string }[];
  /** Processo atual já modelado (BPMN importado): dispensa a modelagem do as-is. */
  asIsGraph?: unknown;
  usuario?: unknown;
}

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

const MAX_IMAGES = 8;
const MAX_IMAGES_CHARS = 4_500_000;
const MAX_INPUT_CHARS = 120_000;
const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];

/** Valida as imagens recebidas (tipo, base64, quantidade e tamanho). Devolve a mensagem de erro, se houver. */
function imagesProblem(images: RequestBody["images"]): string | null {
  if (!Array.isArray(images) || images.length === 0) return "Nenhuma imagem enviada.";
  if (images.length > MAX_IMAGES) return `No máximo ${MAX_IMAGES} imagens por análise.`;
  let total = 0;
  for (const img of images) {
    if (!img || !ALLOWED_IMAGE_TYPES.includes(img.media_type)) return "Tipo de imagem não suportado.";
    if (typeof img.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(img.data)) return "Imagem inválida.";
    total += img.data.length;
  }
  return total > MAX_IMAGES_CHARS ? "As imagens são grandes demais." : null;
}

const TRANSCRIBE_SYSTEM = `Você lê imagens de documentos e diagramas que descrevem um processo de trabalho (fluxogramas, quadros brancos, formulários, páginas escaneadas de procedimentos) e transcreve o que está mostrado.

Regras:
- Transcreva fielmente: o título do processo, os responsáveis/setores, cada atividade na ordem do fluxo, as decisões (com a pergunta e o destino de cada resposta), os retornos/retrabalhos, prazos e observações escritas.
- Escreva em português, em texto simples: uma linha "Processo: <título>", uma linha "Responsáveis: ...", e depois as etapas numeradas, uma por linha, dizendo quem executa. Decisões e desvios no formato "Se <condição>: vai para o passo N".
- NÃO invente etapas, responsáveis ou informações que não estejam visíveis. Trechos ilegíveis: escreva [ilegível].
- Se as imagens não mostrarem um processo, diga isso em uma frase.
- Responda SOMENTE com o JSON no formato solicitado.`;

interface RawGraph {
  process_name: string;
  lanes: { id: string; name: string }[];
  elements: { id: string; type: string; name: string; lane: string }[];
  flows: { id: string; source: string; target: string; name?: string }[];
}

function toBpmnGraph(raw: RawGraph): BpmnGraph {
  return {
    processName: raw.process_name,
    lanes: raw.lanes,
    elements: raw.elements.map((e) => ({
      id: e.id,
      type: e.type as BpmnGraph["elements"][number]["type"],
      name: e.name,
      lane: e.lane,
    })),
    flows: raw.flows,
  };
}

/** Corrige desvios comuns do modelo: listas devolvidas como texto JSON e nome do processo omitido. */
function normalizeRawGraph(fallbackName: string) {
  return (graph: RawGraph): RawGraph => {
    if (!graph || typeof graph !== "object") return graph;
    const g = graph as unknown as Record<string, unknown>;
    for (const key of ["lanes", "elements", "flows"]) {
      if (typeof g[key] === "string") {
        try {
          g[key] = JSON.parse(g[key] as string);
        } catch {
          /* mantém como está; a validação vai rejeitar */
        }
      }
    }
    if (typeof g.process_name !== "string" || !g.process_name) g.process_name = fallbackName;
    return graph;
  };
}

function isValidRawGraph(graph: unknown): graph is RawGraph {
  const g = graph as RawGraph | undefined;
  return !!g && typeof g.process_name === "string" && Array.isArray(g.lanes) && Array.isArray(g.elements) && Array.isArray(g.flows);
}

/** Descreve o processo só com nomes (sem ids técnicos), para alimentar as chamadas seguintes:
 *  evita que o modelo cite "task_x" nos textos e gasta menos tokens. */
function graphSummaryText(graph: RawGraph): string {
  const kind: Record<string, string> = {
    startEvent: "Início",
    endEvent: "Fim",
    task: "Atividade",
    userTask: "Atividade do usuário",
    serviceTask: "Atividade automática",
    exclusiveGateway: "Decisão",
    parallelGateway: "Paralelismo",
  };
  const nameOf = new Map(graph.elements.map((e) => [e.id, e.name || e.id]));
  const perLane = graph.lanes
    .map(
      (l) =>
        `${l.name}:\n` +
        graph.elements
          .filter((e) => e.lane === l.id)
          .map((e) => `  - [${kind[e.type] ?? e.type}] ${e.name}`)
          .join("\n")
    )
    .join("\n");
  const flows = graph.flows
    .map((f) => `${nameOf.get(f.source) ?? f.source} -> ${nameOf.get(f.target) ?? f.target}${f.name ? ` (${f.name})` : ""}`)
    .join("\n");
  return `Processo: ${graph.process_name}\n\nAtividades por responsável:\n${perLane}\n\nSequência:\n${flows}`;
}

/** JSON.parse tolerante: o modelo às vezes fecha o objeto com chaves/colchetes a mais no final. */
function parseLooseJson(text: string): unknown {
  let t = text.trim();
  let lastError: unknown;
  for (let i = 0; i < 4; i++) {
    try {
      return JSON.parse(t);
    } catch (e) {
      lastError = e;
      if (!/[}\]]$/.test(t)) break;
      t = t.slice(0, -1).trimEnd();
    }
  }
  throw lastError;
}

class AiFieldError extends Error {
  constructor(message: string, public debugKeys: string[], public stopReason: string) {
    super(message);
  }
}

interface UsageEntry {
  step: string;
  model: string;
  attempt: number;
  input_tokens: number;
  output_tokens: number;
  ok: boolean;
  note?: string;
}

interface CallOptions {
  step: string;
  usage: UsageEntry[];
}

function summarizeUsage(entries: UsageEntry[]) {
  const by_step: Record<string, { model: string; attempts: number; input_tokens: number; output_tokens: number; retry_notes: string[] }> = {};
  for (const e of entries) {
    const s = (by_step[e.step] ??= { model: e.model, attempts: 0, input_tokens: 0, output_tokens: 0, retry_notes: [] });
    if (e.note) s.retry_notes.push(`tentativa ${e.attempt}: ${e.note}`);
    s.attempts += 1;
    s.input_tokens += e.input_tokens;
    s.output_tokens += e.output_tokens;
  }
  return {
    calls: entries.length,
    input_tokens: entries.reduce((a, e) => a + e.input_tokens, 0),
    output_tokens: entries.reduce((a, e) => a + e.output_tokens, 0),
    by_step,
  };
}

/** Pede ao Gemini um JSON com UMA propriedade obrigatória e repete até 3 vezes quando a IA omite o
 *  campo ou devolve uma estrutura incompleta. */
async function callGemini<T>(
  opts: CallOptions,
  system: string,
  userContent: string | ContentBlock[],
  fieldName: string,
  fieldSchema: Record<string, unknown>,
  isValid: (value: T) => boolean = () => true,
  normalize: (value: T) => T = (v) => v
): Promise<T> {
  let lastError: AiFieldError | undefined;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const { value: raw, entry } = await callGeminiOnce<T>(opts, attempt, system, userContent, fieldName, fieldSchema);
      const value = normalize(raw);
      if (!isValid(value)) {
        const shape =
          value && typeof value === "object"
            ? Object.entries(value as Record<string, unknown>).map(([k, v]) => `${k}:${Array.isArray(v) ? "array" : typeof v}`)
            : [typeof value];
        console.log(JSON.stringify({ event: "invalid_structure", step: opts.step, model: MODEL, attempt, shape }));
        entry.note = [entry.note, `estrutura inválida (${shape.join(", ")})`].filter(Boolean).join(" | ");
        lastError = new AiFieldError(`A IA retornou o campo '${fieldName}' com estrutura incompleta.`, shape, "invalid_structure");
        continue;
      }
      entry.ok = true;
      return value;
    } catch (err) {
      if (!(err instanceof AiFieldError)) throw err;
      lastError = err;
    }
  }
  throw lastError;
}

async function callGeminiOnce<T>(
  opts: CallOptions,
  attempt: number,
  system: string,
  userContent: string | ContentBlock[],
  fieldName: string,
  fieldSchema: Record<string, unknown>
): Promise<{ value: T; entry: UsageEntry }> {
  const parts =
    typeof userContent === "string"
      ? [{ text: userContent }]
      : userContent.map((c) =>
          c.type === "text" ? { text: c.text } : { inlineData: { mimeType: c.source.media_type, data: c.source.data } }
        );
  const enviar = () =>
    fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY! },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts }],
        generationConfig: {
          maxOutputTokens: 16000,
          responseMimeType: "application/json",
          responseSchema: { type: "object", properties: { [fieldName]: fieldSchema }, required: [fieldName] },
        },
      }),
    });

  // sobrecarga do Google costuma ser passageira: tenta mais duas vezes
  let response = await enviar();
  for (const pausa of [2000, 6000]) {
    if (response.status !== 503 && response.status !== 429) break;
    await new Promise((r) => setTimeout(r, pausa));
    response = await enviar();
  }
  if (!response.ok) {
    // o detalhe fica só no log da função
    console.log(JSON.stringify({ event: "gemini_error", status: response.status, body: (await response.text()).slice(0, 500) }));
    throw new Error(
      response.status === 503 || response.status === 429
        ? "O serviço de IA está sobrecarregado ou sem cota. Tente novamente em alguns minutos."
        : `Falha na chamada à IA (código ${response.status}).`
    );
  }

  const data = await response.json();
  const entry: UsageEntry = {
    step: opts.step,
    model: MODEL,
    attempt,
    input_tokens: data.usageMetadata?.promptTokenCount ?? 0,
    output_tokens: (data.usageMetadata?.candidatesTokenCount ?? 0) + (data.usageMetadata?.thoughtsTokenCount ?? 0),
    ok: false,
  };
  opts.usage.push(entry);

  const stop = data.candidates?.[0]?.finishReason ?? "sem resposta";
  const text = (data.candidates?.[0]?.content?.parts ?? []).map((p: { text?: string }) => p.text ?? "").join("");
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = parseLooseJson(text) as Record<string, unknown>;
  } catch {
    parsed = undefined;
  }
  if (!parsed || parsed[fieldName] === undefined) {
    entry.note = `campo ausente (parada: ${stop})`;
    throw new AiFieldError(`A IA não retornou o campo '${fieldName}'.`, Object.keys(parsed ?? {}), stop);
  }
  return { value: parsed[fieldName] as T, entry };
}

/** Devolve a resposta de recusa quando o teto do dia acabou (ou não pôde ser conferido). */
async function conferirLimite(): Promise<Response | null> {
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data, error } = await admin.rpc("registrar_uso_ia", { limite: LIMITE_DIARIO });
  if (!error && data === true) return null;
  const mensagem = error
    ? "Não foi possível conferir o limite de uso. Tente novamente."
    : "O limite diário de análises foi atingido. Tente novamente amanhã.";
  return new Response(JSON.stringify({ error: mensagem }), {
    status: error ? 500 : 429,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/** Nome, órgão e e-mail informados na entrada do site (não são conferidos). */
function usuarioValido(u: unknown): u is { nome: string; orgao: string; email: string } {
  const { nome, orgao, email } = (u ?? {}) as Record<string, unknown>;
  const texto = (v: unknown, min: number, max: number) => typeof v === "string" && v.trim().length >= min && v.length <= max;
  return texto(nome, 3, 120) && texto(orgao, 2, 120) && texto(email, 5, 160) && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test((email as string).trim());
}

/** Guarda quem usou e qual processo. Uma falha aqui não derruba a análise já pronta. */
async function registrarAnalise(u: { nome: string; orgao: string; email: string }, tipo: string, processo: string) {
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { error } = await admin.from("analises").insert({
    nome: u.nome.trim(),
    orgao: u.orgao.trim(),
    email: u.email.trim().toLowerCase(),
    tipo,
    processo: processo.slice(0, 200),
  });
  if (error) console.log(JSON.stringify({ event: "registro_falhou", message: error.message }));
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  if (!GEMINI_API_KEY) {
    return new Response(JSON.stringify({ error: "GEMINI_API_KEY não configurada nos secrets da função." }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const usage: UsageEntry[] = [];
  try {
    const body: RequestBody = await req.json();

    const badRequest = (message: string) =>
      new Response(JSON.stringify({ error: message }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });

    if (body.mode === "transcribe") {
      const problem = imagesProblem(body.images);
      if (problem) return badRequest(problem);
      const bloqueio = await conferirLimite();
      if (bloqueio) return bloqueio;
      const description = await callGemini<string>(
        { step: "transcribe_images", usage },
        TRANSCRIBE_SYSTEM,
        [
          ...body.images!.map(
            (img): ContentBlock => ({ type: "image", source: { type: "base64", media_type: img.media_type, data: img.data } })
          ),
          { type: "text", text: "Transcreva o processo mostrado nesta(s) imagem(ns)." },
        ],
        "description",
        { type: "string" },
        (v) => typeof v === "string" && v.trim().length > 20
      );
      const transcribeUsage = summarizeUsage(usage);
      console.log(JSON.stringify({ event: "transcribe_usage", ...transcribeUsage }));
      return new Response(JSON.stringify({ text: description, usage: transcribeUsage }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (!body.input || !body.inputType) return badRequest("Campos 'input' e 'inputType' são obrigatórios.");
    if (body.input.length > MAX_INPUT_CHARS) return badRequest("O texto do processo é longo demais.");
    if (!usuarioValido(body.usuario)) return badRequest("Informe nome, órgão e e-mail para usar o assistente. Recarregue a página.");

    let importedAsIs: RawGraph | undefined;
    if (body.asIsGraph !== undefined) {
      const candidate = normalizeRawGraph(body.input)(body.asIsGraph as RawGraph);
      if (!isValidRawGraph(candidate) || candidate.elements.length < 2 || candidate.elements.length > 150) {
        return badRequest("O diagrama BPMN importado é inválido ou grande demais.");
      }
      importedAsIs = candidate;
    }

    const bloqueio = await conferirLimite();
    if (bloqueio) return bloqueio;

    const contextLines = [
      body.inputType === "process_name"
        ? `Nome do processo: ${body.input}`
        : `Lista de atividades informada pelo usuário:\n${body.input}`,
      body.department ? `Departamento/área: ${body.department}` : null,
      body.actors ? `Atores envolvidos: ${body.actors}` : null,
      body.constraintsNotes ? `Restrições/observações: ${body.constraintsNotes}` : null,
    ]
      .filter(Boolean)
      .join("\n");

    const baseSystem = `Você é um especialista sênior em BPM (Business Process Management) e gestão de processos de negócio, com décadas de experiência mapeando e simplificando processos organizacionais (inclusive de órgãos públicos).`;


    // 1) Modelar o as-is
    const asIsRaw: RawGraph = importedAsIs ?? (await callGemini<RawGraph>(
      { step: "as_is_graph", usage },
      `${baseSystem}

Modele o processo "as-is" (como está hoje) a partir do que o usuário fornecer (nome de um processo, OU uma lista de atividades).
- Se o usuário deu uma LISTA DE ATIVIDADES, organize-as na sequência lógica mais provável, identificando atores/raias, decisões (gateways) e o fluxo completo.
- Se o usuário deu apenas um NOME DE PROCESSO, proponha um fluxo "as-is" realista e comum para esse tipo de processo, baseado em boas práticas e no contexto informado.
- Sempre inclua ao menos um evento de início e um de fim, atores em raias (lanes) coerentes, e gateways explícitos para decisões.

${MODELING_RULES}

Responda SOMENTE com o JSON no formato solicitado.`,
      contextLines,
      "as_is",
      graphSchema,
      isValidRawGraph,
      normalizeRawGraph(body.inputType === "process_name" ? body.input : "Processo")
    ));

    if (!isValidRawGraph(asIsRaw)) {
      return new Response(JSON.stringify({ error: "A IA retornou uma modelagem as-is incompleta." }), {
        status: 502,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const asIsSummaryText = graphSummaryText(asIsRaw);

    // 2) Diagnosticar o as-is
    const diagnosisUserContent = `Contexto original informado pelo usuário:\n${contextLines}\n\nModelagem as-is:\n${asIsSummaryText}`;
    const summary = await callGemini<string>(
      { step: "summary", usage },
      `${baseSystem}\n\nEscreva um resumo executivo (2-4 frases, em português) do processo e do seu principal problema, com base na modelagem as-is fornecida. Responda SOMENTE com o JSON no formato solicitado.`,
      diagnosisUserContent,
      "summary",
      { type: "string" },
      (v) => typeof v === "string" && v.trim().length > 0
    );
    const issuesFound = await callGemini<string[]>(
      { step: "issues", usage },
      `${baseSystem}\n\nIdentifique, em português, os problemas do processo as-is fornecido (redundâncias, retrabalho, handoffs desnecessários entre atores, gargalos, aprovações redundantes, etapas que não agregam valor). Responda SOMENTE com o JSON no formato solicitado.`,
      diagnosisUserContent,
      "issues_found",
      { type: "array", items: { type: "string" } },
      (v) => Array.isArray(v) && v.length > 0
    );

    // 3) Modelar o to-be
    const toBeUserContent = `Contexto original informado pelo usuário:\n${contextLines}\n\nModelagem as-is:\n${asIsSummaryText}\n\nProblemas identificados no as-is:\n${issuesFound
      .map((i) => `- ${i}`)
      .join("\n")}`;

    const toBeRaw = await callGemini<RawGraph>(
      { step: "to_be_graph", usage },
      `${baseSystem}

Proponha a versão "to-be" (simplificada) do processo cuja modelagem as-is e diagnóstico você recebeu, aplicando os princípios ECRS (Eliminar, Combinar, Reorganizar, Simplificar), SEM remover controles/aprovações obrigatórios por lei ou compliance.
A aprovação da chefia imediata e a autorização da autoridade competente são controles obrigatórios no serviço público: mantenha-as (podem passar a ser digitais) e elimine apenas aprovações que repitam outra já existente. Mantenha também a comunicação do resultado ao interessado.
O to-be DEVE ter MENOS atividades (task/userTask/serviceTask) do que o as-is e, sempre que possível, menos trocas de raia (handoffs): elimine etapas redundantes, combine etapas do mesmo ator, automatize verificações com serviceTask e remova retrabalho evitável. Mantenha o mesmo nome de processo e, quando fizer sentido, as mesmas raias.

${MODELING_RULES}

Responda SOMENTE com o JSON no formato solicitado.`,
      toBeUserContent,
      "to_be",
      graphSchema,
      isValidRawGraph,
      normalizeRawGraph(asIsRaw.process_name)
    );

    if (!isValidRawGraph(toBeRaw)) {
      return new Response(JSON.stringify({ error: "A IA retornou uma modelagem to-be incompleta." }), {
        status: 502,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // 4) Recomendações do to-be
    const recommendations = await callGemini<string[]>(
      { step: "recommendations", usage },
      `${baseSystem}\n\nListe, em português, as melhorias aplicadas na versão to-be em relação ao as-is, cada uma citando o princípio ECRS usado (Eliminar/Combinar/Reorganizar/Simplificar). Responda SOMENTE com o JSON no formato solicitado.`,
      `Modelagem as-is:\n${asIsSummaryText}\n\nModelagem to-be:\n${graphSummaryText(toBeRaw)}`,
      "recommendations",
      { type: "array", items: { type: "string" } },
      (v) => Array.isArray(v) && v.length > 0
    );

    const asIsGraph = sanitizeGraph(toBpmnGraph(asIsRaw));
    const toBeGraph = sanitizeGraph(toBpmnGraph(toBeRaw));
    const asIsXml = buildBpmnXml(asIsGraph);
    const toBeXml = buildBpmnXml(toBeGraph);
    const asIsMetrics = computeGraphMetrics(asIsGraph);
    const toBeMetrics = computeGraphMetrics(toBeGraph);

    const usageSummary = summarizeUsage(usage);
    console.log(JSON.stringify({ event: "analysis_usage", ...usageSummary }));
    await registrarAnalise(body.usuario, importedAsIs ? "bpmn" : body.inputType, asIsRaw.process_name);

    return new Response(
      JSON.stringify({
        processName: asIsRaw.process_name,
        asIs: { xml: asIsXml, graph: asIsRaw },
        toBe: { xml: toBeXml, graph: toBeRaw },
        analysis: { summary, issues_found: issuesFound, recommendations },
        metrics: {
          steps_before: asIsMetrics.steps,
          steps_after: toBeMetrics.steps,
          handoffs_before: asIsMetrics.handoffs,
          handoffs_after: toBeMetrics.handoffs,
        },
        usage: usageSummary,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (error) {
    // Chamadas que falharam também são cobradas: registra o consumo mesmo no erro.
    const failedUsage = summarizeUsage(usage);
    console.log(JSON.stringify({ event: "analysis_failed", error: (error as Error).message, ...failedUsage }));
    if (error instanceof AiFieldError) {
      return new Response(
        JSON.stringify({
          error: error.message,
          debug_keys: error.debugKeys,
          debug_stop_reason: error.stopReason,
          usage: failedUsage,
        }),
        { status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ error: `Erro inesperado: ${(error as Error).message}` }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
