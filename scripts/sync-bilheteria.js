// Sincroniza vendas (tickets) da API da Bilheteria Digital com o Supabase (tabela lab_state, linha id=3).
// Roda via GitHub Actions em cron. Node 20+ (fetch nativo, sem dependências externas).

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const BD_SEED_TOKEN = process.env.BD_SEED_TOKEN; // usado só se ainda não houver token salvo no Supabase
const BD_BASE = "https://ms.bilheteriadigital.net/partners";
const CONFIG_ROW_ID = 3; // linha dedicada à sincronização, separada do estado principal do app (id=1)

if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error("Faltam SUPABASE_URL / SUPABASE_SERVICE_KEY nos secrets do repo.");
  process.exit(1);
}

const sbHeaders = {
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
  "Content-Type": "application/json",
};

async function getConfig() {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/lab_state?id=eq.${CONFIG_ROW_ID}&select=data`,
    { headers: sbHeaders }
  );
  // Se o Supabase não responder OK (instabilidade, timeout, etc.), NÃO
  // assume que "não existe configuração ainda" — isso fazia o script criar
  // uma lista de eventos vazia e salvar por cima da de verdade. Aborta em
  // vez de arriscar apagar o que já está lá.
  if (!res.ok) {
    throw new Error(`Falha ao ler config (HTTP ${res.status}) — abortando sem salvar nada.`);
  }
  let rows;
  try {
    rows = await res.json();
  } catch {
    throw new Error("Resposta ilegível ao ler config (não é JSON) — abortando sem salvar nada.");
  }
  if (!Array.isArray(rows)) {
    throw new Error("Resposta inesperada ao ler config — abortando sem salvar nada.");
  }
  if (rows.length > 0) return rows[0].data;
  return { token: BD_SEED_TOKEN || null, eventos: [], resultados: {} };
}

async function saveConfig(data) {
  const patch = await fetch(
    `${SUPABASE_URL}/rest/v1/lab_state?id=eq.${CONFIG_ROW_ID}`,
    {
      method: "PATCH",
      headers: { ...sbHeaders, Prefer: "return=representation" },
      body: JSON.stringify({ data }),
    }
  );
  const patched = await patch.json();
  if (Array.isArray(patched) && patched.length > 0) return;

  await fetch(`${SUPABASE_URL}/rest/v1/lab_state`, {
    method: "POST",
    headers: { ...sbHeaders, Prefer: "return=minimal" },
    body: JSON.stringify({ id: CONFIG_ROW_ID, data }),
  });
}

async function refreshToken(oldToken) {
  try {
    const res = await fetch(`${BD_BASE}/generate-token`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: oldToken },
      body: JSON.stringify({ old_token: oldToken }),
    });
    const body = await res.json();
    const newToken =
      body?.body?.Token || body?.Token || body?.token || body?.body?.token;
    if (newToken) {
      console.log("Token renovado com sucesso.");
      return newToken;
    }
    console.warn("generate-token não retornou um token reconhecível:", JSON.stringify(body));
    return oldToken;
  } catch (e) {
    console.warn("Falha ao renovar token, usando o atual:", e.message);
    return oldToken;
  }
}

async function fetchAllTickets(idEvent, token) {
  let page = 1;
  let totalPages = 1;
  const tickets = [];
  do {
    const url = `${BD_BASE}/tickets?id_event=${idEvent}&page=${page}&limit=100`;
    const res = await fetch(url, { headers: { Authorization: token } });
    const rawText = await res.text();
    console.log(`  [debug] página ${page}: HTTP ${res.status}, resposta: ${rawText.slice(0, 500)}`);
    if (!res.ok) {
      console.warn(`Evento ${idEvent}: erro HTTP ${res.status} na página ${page}`);
      break;
    }
    let json;
    try {
      json = JSON.parse(rawText);
    } catch {
      console.warn(`Evento ${idEvent}: resposta não é JSON válido`);
      break;
    }
    const body = json?.body;
    if (!body) break;
    tickets.push(...(body.tickets || []));
    totalPages = body.total_pages || 1;
    page++;
  } while (page <= totalPages);
  return tickets;
}

// Considera venda válida tudo que NÃO estiver claramente cancelado/estornado/devolvido/etc.
// Tickets sem order_status preenchido (ex.: PDV físico) contam como válidos.
const INVALID_STATUSES = [
  "cancelado", "estornado", "reembolsado", "devolvido",
  "recusado", "negado", "rejeitado"
];

function isValidSale(t) {
  const status = String(t.order_status || "").trim().toLowerCase();
  return !INVALID_STATUSES.includes(status);
}

// Loga a contagem de cada order_status bruto encontrado no evento,
// pra sabermos exatamente o que está sendo excluído e por quê.
function logStatusBreakdown(tickets) {
  const counts = {};
  for (const t of tickets) {
    const raw = t.order_status === undefined || t.order_status === null || t.order_status === ""
      ? "(vazio)"
      : t.order_status;
    counts[raw] = (counts[raw] || 0) + 1;
  }
  console.log("  [debug] contagem por order_status:", JSON.stringify(counts));
}

// Cortesia = ingresso emitido sem venda. O sistema acompanha INGRESSOS VENDIDOS
// (quantidade e receita), então cortesias ficam fora de qtd/valor e são
// contadas à parte. Critério: valor zerado OU tipo/setor com "cortesia" no nome.
const COURTESY_RX = /cortesia|courtesy/i;

function parseValor(t) {
  return parseFloat(String(t.value ?? "0").replace(",", ".")) || 0;
}

function isCortesia(t) {
  // valor explicitamente zerado = emitido sem cobrança. Campo ausente/vazio NÃO
  // conta como cortesia (mantém o comportamento antigo pra não sumir venda).
  const temValor = t.value !== undefined && t.value !== null && String(t.value).trim() !== "";
  if (temValor && parseValor(t) <= 0) return true;
  if (COURTESY_RX.test(String(t.ticket_type_name || ""))) return true;
  if (COURTESY_RX.test(String(t.sector_name || ""))) return true;
  return false;
}

function diaDe(t) {
  const rawData = t.order_datetime || t.validation_datetime || t.event_start_datetime || "";
  return String(rawData).slice(0, 10);
}

function aggregate(tickets) {
  const validTickets = tickets.filter(isValidSale);
  const out = {
    total: 0,                 // ingressos VENDIDOS (sem cortesias) — é o número do app
    cortesias: 0,             // cortesias emitidas (informativo, fora de total/valor)
    emitidos: 0,              // vendidos + cortesias (bate com "Ingressos emitidos" da BD)
    totalBruto: tickets.length, // inclui cancelados/pendentes, só para conferência
    valorTotal: 0,
    porSetor: {},
    porTipo: {},
    cortesiasPorTipo: {},
    porDia: {},
  };
  for (const t of validTickets) {
    const valor = parseValor(t);
    const dia = diaDe(t);
    out.emitidos++;

    if (isCortesia(t)) {
      out.cortesias++;
      const tipoC = t.ticket_type_name || "—";
      out.cortesiasPorTipo[tipoC] = (out.cortesiasPorTipo[tipoC] || 0) + 1;
      if (dia) {
        out.porDia[dia] = out.porDia[dia] || { qtd: 0, valor: 0, cortesias: 0 };
        out.porDia[dia].cortesias++;
      }
      continue; // não entra em qtd nem em valor
    }

    out.total++;
    out.valorTotal += valor;

    const setor = t.sector_name || "—";
    out.porSetor[setor] = out.porSetor[setor] || { qtd: 0, valor: 0 };
    out.porSetor[setor].qtd++;
    out.porSetor[setor].valor += valor;

    const tipo = t.ticket_type_name || "—";
    out.porTipo[tipo] = out.porTipo[tipo] || { qtd: 0, valor: 0 };
    out.porTipo[tipo].qtd++;
    out.porTipo[tipo].valor += valor;

    if (dia) {
      out.porDia[dia] = out.porDia[dia] || { qtd: 0, valor: 0, cortesias: 0 };
      out.porDia[dia].qtd++;
      out.porDia[dia].valor += valor;
    }
  }
  out.valorTotal = Math.round(out.valorTotal * 100) / 100;
  for (const d of Object.values(out.porDia)) d.valor = Math.round(d.valor * 100) / 100;
  return out;
}

async function main() {
  const config = await getConfig();

  if (!config.token) {
    console.error("Nenhum token disponível (nem salvo no Supabase, nem BD_SEED_TOKEN). Abortando.");
    process.exit(1);
  }

  const newToken = await refreshToken(config.token);
  config.token = newToken;

  if (process.env.DEBUG_LIST_EVENTS === "true") {
    console.log("Modo diagnóstico: buscando tickets SEM filtro de evento...");
    const url = `${BD_BASE}/tickets?page=1&limit=50`;
    const res = await fetch(url, { headers: { Authorization: newToken } });
    const rawText = await res.text();
    console.log(`HTTP ${res.status}: ${rawText.slice(0, 2000)}`);
    await saveConfig(config);
    return;
  }

  if (!Array.isArray(config.eventos) || config.eventos.length === 0) {
    // Antes, isto salvava a config (com eventos:[]) de volta no banco —
    // se a lista só estava "vazia" por causa de uma falha transitória na
    // leitura, esse save apagava a lista de verdade. Agora só avisa e
    // encerra, sem gravar nada.
    console.log("Nenhum evento configurado em lab_state.id=3.data.eventos. Nada a sincronizar.");
    return;
  }

  config.resultados = config.resultados || {};
  for (const evento of config.eventos) {
    const idEvent = evento.id_event;
    console.log(`Buscando tickets do evento ${idEvent} (${evento.nome || "sem nome"})...`);
    const tickets = await fetchAllTickets(idEvent, newToken);
    logStatusBreakdown(tickets);
    const agg = aggregate(tickets);
    agg.atualizadoEm = new Date().toISOString();
    config.resultados[idEvent] = agg;
    console.log(`  -> ${agg.total} vendidos + ${agg.cortesias} cortesias = ${agg.emitidos} emitidos (${agg.totalBruto} no total bruto), R$ ${agg.valorTotal}`);
    console.log("  [debug] cortesias por tipo:", JSON.stringify(agg.cortesiasPorTipo));
  }

  await saveConfig(config);
  console.log("Sincronização concluída.");
}

main().catch((e) => {
  console.error("Erro fatal:", e);
  process.exit(1);
});
