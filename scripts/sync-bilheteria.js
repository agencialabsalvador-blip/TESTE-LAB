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

// Busca TODAS as páginas de tickets de um evento.
// Segurança (auditoria 06/12): se qualquer página falhar ou se a quantidade lida
// não bater com o total que a própria API informa (total_records), LANÇA ERRO —
// quem chama mantém os dados anteriores em vez de gravar um número menor (ou zero).
// Tickets repetidos entre páginas (venda nova durante a leitura empurra a lista)
// são contados uma vez só (pelo ticket_id), desde que a conta feche com total_records.
// Se não bater, tenta mais uma vez.
async function fetchAllTicketsOnce(idEvent, token) {
  let page = 1;
  let totalPages = 1;
  let totalRecords = null;
  const porId = new Map();
  const semId = [];
  const brutos = [];
  do {
    const url = `${BD_BASE}/tickets?id_event=${idEvent}&page=${page}&limit=100`;
    const res = await fetch(url, { headers: { Authorization: token } });
    const rawText = await res.text();
    console.log(`  [debug] página ${page}: HTTP ${res.status}, resposta: ${rawText.slice(0, 500)}`);
    if (!res.ok) throw new Error(`erro HTTP ${res.status} na página ${page}`);
    let json;
    try {
      json = JSON.parse(rawText);
    } catch {
      throw new Error(`resposta não é JSON válido na página ${page}`);
    }
    const body = json?.body;
    if (!body || !Array.isArray(body.tickets)) throw new Error(`página ${page} sem lista de tickets`);
    for (const t of body.tickets) {
      brutos.push(t);
      if (t && t.ticket_id != null) porId.set(String(t.ticket_id), t);
      else semId.push(t);
    }
    totalPages = Number(body.total_pages) || 1;
    const tr = Number(body.total_records);
    if (Number.isFinite(tr)) totalRecords = tr;
    page++;
  } while (page <= totalPages);
  if (totalRecords === null) throw new Error("a API não informou total_records — não dá para conferir a leitura");
  const unicos = [...porId.values(), ...semId];
  if (unicos.length === totalRecords) return unicos;   // caso normal (ou com repetição entre páginas, já removida)
  if (brutos.length === totalRecords) return brutos;   // ticket_id não é único nesta API: usa a lista como veio
  throw new Error(`leitura incompleta: ${unicos.length} tickets lidos, a API informa ${totalRecords}`);
}

async function fetchAllTickets(idEvent, token) {
  try {
    return await fetchAllTicketsOnce(idEvent, token);
  } catch (e) {
    console.warn(`  Evento ${idEvent}: ${e.message} — tentando de novo...`);
    return await fetchAllTicketsOnce(idEvent, token); // se falhar de novo, o erro sobe
  }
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

// Itens que NÃO são ingresso (produtos, combos, taxas...) listados por evento em
// lab_state.id=3.data.eventos[].excluirTipos — compara (sem diferenciar maiúsculas)
// com o nome do tipo OU do setor. Ficam fora de total/valor/porDia/porTipo e são
// contados à parte em "produtos".
function makeExcluir(lista) {
  const L = (Array.isArray(lista) ? lista : []).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  return (t) => L.length > 0 && (L.includes(String(t.ticket_type_name || "").trim().toLowerCase()) || L.includes(String(t.sector_name || "").trim().toLowerCase()));
}

function aggregate(tickets, excluirTipos) {
  const ehProduto = makeExcluir(excluirTipos);
  const validTickets = tickets.filter(isValidSale);
  const out = {
    total: 0,                 // ingressos VENDIDOS (sem cortesias) — é o número do app
    cortesias: 0,             // cortesias emitidas (informativo, fora de total/valor)
    emitidos: 0,              // vendidos + cortesias (bate com "Ingressos emitidos" da BD)
    totalBruto: tickets.length, // inclui cancelados/pendentes, só para conferência
    valorTotal: 0,
    porSetor: {},
    porDiaSetor: {},          // dia -> setor -> { qtd, valor } (para separar Pista/VIP/Camarote por dia)
    porTipo: {},
    porTipoTodos: {},        // vendidos + cortesias + produtos, por tipo (diagnóstico no app)
    produtos: 0,
    produtosValor: 0,
    produtosPorTipo: {},
    cortesiasPorTipo: {},
    porDia: {},
  };
  for (const t of validTickets) {
    const valor = parseValor(t);
    const dia = diaDe(t);
    const tipoAll = t.ticket_type_name || "—";
    out.porTipoTodos[tipoAll] = out.porTipoTodos[tipoAll] || { qtd: 0, valor: 0, setor: t.sector_name || "—" };
    out.porTipoTodos[tipoAll].qtd++;
    out.porTipoTodos[tipoAll].valor += valor;

    if (ehProduto(t)) {
      out.produtos++;
      out.produtosValor += valor;
      out.produtosPorTipo[tipoAll] = (out.produtosPorTipo[tipoAll] || 0) + 1;
      continue; // não é ingresso: fora de emitidos, total, valor e porDia
    }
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
    if (dia) {
      const pds = (out.porDiaSetor[dia] = out.porDiaSetor[dia] || {});
      pds[setor] = pds[setor] || { qtd: 0, valor: 0 };
      pds[setor].qtd++;
      pds[setor].valor = Math.round((pds[setor].valor + valor) * 100) / 100;
    }
  }
  out.valorTotal = Math.round(out.valorTotal * 100) / 100;
  out.produtosValor = Math.round(out.produtosValor * 100) / 100;
  for (const v of Object.values(out.porTipoTodos)) v.valor = Math.round(v.valor * 100) / 100;
  for (const d of Object.values(out.porDia)) d.valor = Math.round(d.valor * 100) / 100;
  return out;
}

// ---- BILHETIFY (nova bilheteria) ----------------------------------------
// Eventos vendidos pela Bilhetify entram na mesma lista lab_state.id=3.data.eventos:
//   { "nome": "...", "id_event": "bilhetify-<slug>", "fonte": "bilhetify", "url": "https://dashboards.bilhetify.com.br/integrations/sales/<uuid>/?p=<token>" }
// ATENÇÃO: a url tem o token de acesso — fica só no Supabase (lab_state), NUNCA neste repositório (público).
async function fetchBilhetify(url) {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  const rawText = await res.text();
  if (!res.ok) throw new Error(`Bilhetify HTTP ${res.status}: ${rawText.slice(0, 200)}`);
  let json;
  try { json = JSON.parse(rawText); } catch { throw new Error("Bilhetify: resposta não é JSON válido"); }
  if (!json || !json.summary || !Array.isArray(json.sales_by_date)) throw new Error("Bilhetify: formato inesperado (faltam summary/sales_by_date)");
  return json;
}

// Converte o JSON da Bilhetify para o mesmo formato que o app já lê (total, valorTotal, porDia, porSetor, porTipo...).
function aggregateBilhetify(j) {
  const num = (x) => Number(x) || 0;
  const r2 = (x) => Math.round(num(x) * 100) / 100;
  const out = {
    fonte: "bilhetify",
    total: num(j.summary.total_attendees != null ? j.summary.total_attendees : j.summary.total_quantity),
    cortesias: 0, emitidos: 0, totalBruto: 0,
    valorTotal: r2(j.summary.total_revenue),
    porSetor: {}, porTipo: {}, porTipoTodos: {}, porLote: {}, cortesiasPorTipo: {},
    produtos: 0, produtosValor: 0, produtosPorTipo: {}, porDiaSetor: {}, porDia: {},
  };
  out.emitidos = out.total; out.totalBruto = out.total;
  const setorNome = {};
  for (const s of j.event_sectors || []) {
    setorNome[s.event_sector_id] = s.name;
    out.porSetor[s.name] = { qtd: num(s.total_attendees != null ? s.total_attendees : s.total_quantity), valor: r2(s.total_revenue) };
  }
  for (const t of j.tickets || []) {
    const setor = setorNome[t.event_sector_id] || "—";
    const lote = t.lote_number != null ? ` · lote ${t.lote_number}` : "";
    const nome = `${t.name}${lote}`;
    const q = num(t.total_attendees != null ? t.total_attendees : t.total_quantity);
    out.porTipo[nome] = { qtd: q, valor: r2(t.total_revenue) };
    out.porTipoTodos[nome] = { qtd: q, valor: r2(t.total_revenue), setor };
    const lk = `${setor} · lote ${t.lote_number != null ? t.lote_number : "?"}`;
    const L = (out.porLote[lk] = out.porLote[lk] || { qtd: 0, valor: 0, preco: num(t.price) });
    L.qtd += q; L.valor = r2(L.valor + num(t.total_revenue));
  }
  for (const d of j.sales_by_date || []) {
    const dia = String(d.sale_date || "").slice(0, 10);
    if (!dia) continue;
    out.porDia[dia] = { qtd: num(d.total_attendees), valor: r2(d.total_revenue), cortesias: 0 };
  }
  if (j.event) out.evento = { nome: j.event.name, inicio: j.event.event_start, fim: j.event.event_end };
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
  const falhas = [];
  for (const evento of config.eventos) {
    const idEvent = evento.id_event;
    // Ticket Maker tem a própria sincronização (scripts/sync-ticketmaker.js) — aqui só pula
    if (evento.fonte === "ticketmaker") continue;
    if (evento.fonte === "bilhetify") {
      // Evento da Bilhetify: não usa a API da Bilheteria Digital
      console.log(`Buscando vendas na Bilhetify: ${idEvent} (${evento.nome || "sem nome"})...`);
      try {
        const _bj = await fetchBilhetify(evento.url);
        // [diagnóstico de fuso] só registra no log, não altera nenhum número
        console.log("  [fuso] Bilhetify sale_date cru (3 mais recentes):", JSON.stringify((_bj.sales_by_date || []).map((d) => d.sale_date).sort().slice(-3)));
        const agg = aggregateBilhetify(_bj);
        agg.atualizadoEm = new Date().toISOString();
        // Venda por dia de cada setor: a Bilhetify só informa o acumulado por setor. Guardamos uma
        // foto diária do acumulado (horário de Salvador) e a venda do dia = foto do dia − foto anterior.
        // Começa a valer a partir do dia em que esta versão passar a rodar.
        {
          const antR = config.resultados[idEvent] || {};
          const hojeBA = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10); // America/Bahia (UTC−3, sem horário de verão)
          const snaps = Object.assign({}, antR.snapSetor || {});
          snaps[hojeBA] = {};
          for (const [k, v] of Object.entries(agg.porSetor)) snaps[hojeBA][k] = { qtd: v.qtd, valor: v.valor };
          const ks = Object.keys(snaps).sort();
          while (ks.length > 90) delete snaps[ks.shift()];
          agg.snapSetor = snaps;
          const kk = Object.keys(snaps).sort();
          for (let i = 1; i < kk.length; i++) {
            const a0 = snaps[kk[i - 1]], b0 = snaps[kk[i]], o = {};
            for (const s0 of Object.keys(b0)) {
              const qa = (a0[s0] || {}).qtd || 0, va = (a0[s0] || {}).valor || 0;
              o[s0] = { qtd: Math.max(0, (b0[s0].qtd || 0) - qa), valor: Math.max(0, Math.round(((b0[s0].valor || 0) - va) * 100) / 100) };
            }
            agg.porDiaSetor[kk[i]] = o;
          }
          agg.porDiaSetorDesde = kk[0];
        }
        delete agg.ultimoErro;
        config.resultados[idEvent] = agg;
        console.log(`  -> ${agg.total} ingressos, R$ ${agg.valorTotal}, ${Object.keys(agg.porDia).length} dias, setores: ${Object.keys(agg.porSetor).join(", ")}`);
      } catch (e) {
        console.warn(`  Bilhetify ${idEvent}: ${e.message} — mantém os dados anteriores.`);
        // registra a falha no próprio resultado (o app/painel podem avisar) e faz o workflow ficar VERMELHO
        falhas.push(`${idEvent}: ${e.message}`);
        const ant = config.resultados[idEvent];
        if (ant) ant.ultimoErro = { em: new Date().toISOString(), msg: String(e.message).slice(0, 200) };
      }
      continue;
    }
    console.log(`Buscando tickets do evento ${idEvent} (${evento.nome || "sem nome"})...`);
    let tickets;
    try {
      tickets = await fetchAllTickets(idEvent, newToken);
    } catch (e) {
      // NÃO grava: mantém o último resultado completo e marca a falha
      console.warn(`  Evento ${idEvent}: ${e.message} — mantém os dados anteriores.`);
      falhas.push(`${idEvent}: ${e.message}`);
      const ant = config.resultados[idEvent];
      if (ant) ant.ultimoErro = { em: new Date().toISOString(), msg: String(e.message).slice(0, 200) };
      continue;
    }
    logStatusBreakdown(tickets);
    // [diagnóstico de fuso] só registra no log, não altera nenhum número
    {
      const ord = tickets.filter((t) => t && t.order_datetime).map((t) => String(t.order_datetime)).sort();
      console.log("  [fuso] order_datetime cru (3 mais recentes):", JSON.stringify(ord.slice(-3)), "| dia usado:", JSON.stringify(ord.slice(-3).map((x) => x.slice(0, 10))));
    }
    const agg = aggregate(tickets, evento.excluirTipos);
    agg.atualizadoEm = new Date().toISOString();
    config.resultados[idEvent] = agg;
    console.log(`  -> ${agg.total} vendidos + ${agg.cortesias} cortesias = ${agg.emitidos} emitidos (${agg.totalBruto} no total bruto), R$ ${agg.valorTotal}`);
    console.log("  [debug] cortesias por tipo:", JSON.stringify(agg.cortesiasPorTipo));
    console.log("  [debug] todos os tipos (qtd/valor):", JSON.stringify(agg.porTipoTodos));
    if (agg.produtos) console.log(`  [debug] ${agg.produtos} itens excluídos como produto:`, JSON.stringify(agg.produtosPorTipo));
    if (tickets[0]) console.log("  [debug] campos de um ticket:", Object.keys(tickets[0]).join(", "));
  }

  // Não apaga o que a sincronização da Ticket Maker gravou enquanto este script rodava:
  // relê a linha e mantém os resultados dos eventos Ticket Maker como estão no banco agora.
  try {
    const fresh = await getConfig();
    for (const ev of config.eventos) {
      if (ev && ev.fonte === "ticketmaker" && fresh.resultados && fresh.resultados[ev.id_event]) config.resultados[ev.id_event] = fresh.resultados[ev.id_event];
    }
  } catch (e) { console.warn("  aviso: não consegui reler a config antes de gravar (" + e.message + ")"); }
  await saveConfig(config);
  console.log("Sincronização concluída.");
  if (falhas.length) {
    console.error("ATENÇÃO — eventos que NÃO atualizaram (dados antigos mantidos):\n  " + falhas.join("\n  "));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("Erro fatal:", e);
  process.exit(1);
});
