// ─────────────────────────────────────────────────────────────────────────────
// Sincronização Ticket Maker → Supabase (lab_state id=3) → LAB Intelligence
//
// A Ticket Maker não tem API para o organizador. Este script entra no painel
// (organizador.ticketmaker.com.br) com login e senha, abre o Relatório Analítico
// de Vendas do evento, exporta a planilha e grava o resumo por dia no mesmo lugar
// onde ficam as vendas da Bilheteria Digital e da Bilhetify.
//
// Configuração (nada sensível neste arquivo — o repositório é público):
//   • GitHub › Settings › Secrets › Actions:  TM_LOGIN e TM_SENHA (login do painel)
//   • lab_state.id=3.data.eventos recebe um item por evento:
//       { "nome": "PAGODE DOS DESEJOS - 12/12 (Ticket Maker)", "id_event": "tm-desejos-1212",
//         "fonte": "ticketmaker", "tmEvento": "Pagode dos Desejos", "tmData": "12/12" }
//     tmEvento = nome do evento como aparece em "Meus eventos"; tmData (opcional) separa edições.
//   • Verificação em duas etapas: o site só pede o código no 1º acesso de um aparelho. A sessão
//     (cookies) fica guardada na tabela tm_sessao do Supabase — só a chave de serviço lê (RLS sem policies).
//     Quando o código for pedido, o robô para e avisa; rode o workflow manualmente informando o código.
//
// Segurança dos dados: em falha, NÃO grava nada por cima — mantém o último
// resultado e registra ultimoErro (o app avisa). O log não mostra login nem senha.
// ─────────────────────────────────────────────────────────────────────────────
const zlib = require("zlib");
const fs = require("fs");
const os = require("os");
const path = require("path");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const TM_LOGIN = process.env.TM_LOGIN || process.env.TM_EMAIL;   // login do painel (ex.: fi.borges)
const TM_CODIGO = String(process.env.TM_CODIGO || "").replace(/\D/g, "");  // código de verificação (só na 1ª vez)
const TM_SENHA = process.env.TM_SENHA;
const DEBUG = process.env.DEBUG_TM === "true";
const TM_URL = process.env.TM_URL || "https://organizador.ticketmaker.com.br/";
const CONFIG_ROW_ID = 3;
const sbHeaders = { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, "Content-Type": "application/json" };

const log = (...a) => console.log(...a);
const dbg = (...a) => { if (DEBUG) console.log("  [diag]", ...a); };
const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ── Supabase ────────────────────────────────────────────────────────────────
async function getConfig() {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/lab_state?id=eq.${CONFIG_ROW_ID}&select=data`, { headers: sbHeaders });
  if (!res.ok) throw new Error(`Falha ao ler config (HTTP ${res.status}) — abortando sem salvar nada.`);
  const rows = await res.json();
  if (!Array.isArray(rows) || !rows.length || !rows[0].data) throw new Error("Config lab_state id=3 não encontrada — abortando sem salvar nada.");
  return rows[0].data;
}
// grava SÓ os resultados dos eventos Ticket Maker, relendo a linha na hora (não apaga o que o outro sync gravou)
async function saveResultados(mapa) {
  const fresh = await getConfig();
  fresh.resultados = fresh.resultados || {};
  for (const [id, r] of Object.entries(mapa)) fresh.resultados[id] = r;
  const res = await fetch(`${SUPABASE_URL}/rest/v1/lab_state?id=eq.${CONFIG_ROW_ID}`, {
    method: "PATCH", headers: { ...sbHeaders, Prefer: "return=minimal" }, body: JSON.stringify({ data: fresh }),
  });
  if (!res.ok) throw new Error(`Falha ao gravar (HTTP ${res.status})`);
}

// ── sessão do navegador (tabela tm_sessao, id=1) ─────────────────────────────
async function lerSessao() {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/tm_sessao?id=eq.1&select=estado,url,atualizado`, { headers: sbHeaders });
  if (!res.ok) throw new Error(`Tabela tm_sessao indisponível (HTTP ${res.status}) — rode o SQL de criação`);
  const r = await res.json(); return r[0] || null;
}
async function gravarSessao(estado, url) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/tm_sessao`, {
    method: "POST", headers: { ...sbHeaders, Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ id: 1, estado, url: url || null, atualizado: new Date().toISOString() }),
  });
  if (!res.ok) log(`  aviso: não consegui guardar a sessão (HTTP ${res.status})`);
}

// ── leitor de .xlsx sem dependências (zip + xml) ───────────────────────────
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("Arquivo exportado não é um .xlsx válido");
  const n = buf.readUInt16LE(eocd + 10); let p = buf.readUInt32LE(eocd + 16); const out = {};
  for (let k = 0; k < n; k++) {
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lo = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nl).toString("utf8");
    const lnl = buf.readUInt16LE(lo + 26), lxl = buf.readUInt16LE(lo + 28), data = buf.slice(lo + 30 + lnl + lxl, lo + 30 + lnl + lxl + csize);
    out[name] = method === 8 ? zlib.inflateRawSync(data) : data;
    p += 46 + nl + xl + cl;
  }
  return out;
}
const xmlDec = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d)).replace(/&amp;/g, "&");
// aceita tags com prefixo de namespace (<x:row>, <x:c>… — planilhas geradas em .NET) e células/linhas sem "r"
const T = (nome) => `(?:[A-Za-z_][\\w.-]*:)?${nome}`;
const reTag = (nome, flags = "g") => new RegExp(`<${T(nome)}\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/${T(nome)}>)`, flags);
const textosT = (xml) => [...String(xml || "").matchAll(new RegExp(`<${T("t")}\\b[^>]*>([\\s\\S]*?)<\\/${T("t")}>`, "g"))].map((t) => xmlDec(t[1])).join("");
function readXlsx(buf, todasAbas = false) {
  const z = unzip(buf);
  const ss = [];
  const ssKey = Object.keys(z).find((k) => /^xl\/sharedStrings\.xml$/i.test(k));
  if (ssKey) {
    const x = z[ssKey].toString("utf8");
    for (const m of x.matchAll(reTag("si"))) ss.push(textosT((m[2] || "").replace(new RegExp(`<${T("rPh")}\\b[\\s\\S]*?<\\/${T("rPh")}>`, "g"), "")));
  }
  // primeira aba do arquivo (ordem do workbook; senão a de menor número)
  let sheetName = null;
  try {
    const wb = z["xl/workbook.xml"].toString("utf8"), rels = z["xl/_rels/workbook.xml.rels"].toString("utf8");
    const rid = (wb.match(new RegExp(`<${T("sheet")}\\b[^>]*?r:id="([^"]+)"`)) || [])[1];
    const tgt = rid && (rels.match(new RegExp(`Id="${rid}"[^>]*?Target="([^"]+)"`)) || rels.match(new RegExp(`Target="([^"]+)"[^>]*?Id="${rid}"`)) || [])[1];
    if (tgt) { const k = tgt.replace(/^\/?(xl\/)?/, "xl/"); if (z[k]) sheetName = k; }
  } catch (e) { /* segue pelo nome */ }
  const todas = Object.keys(z).filter((k) => /^xl\/worksheets\/sheet\d*\.xml$/i.test(k)).sort((a, b) => (+(a.match(/(\d+)\.xml$/) || [0, 0])[1]) - (+(b.match(/(\d+)\.xml$/) || [0, 0])[1]));
  if (!sheetName) sheetName = todas[0];
  if (!sheetName) throw new Error("Planilha exportada sem abas");
  const ordem = [sheetName, ...todas.filter((k) => k !== sheetName)];
  if (todasAbas) return ordem.map((k) => leAba(z[k].toString("utf8"), ss));
  return leAba(z[sheetName].toString("utf8"), ss);
}
function leAba(x, ss) {
  const grid = [];
  const col = (ref) => { let c = 0; for (const ch of ref.replace(/\d+/g, "").toUpperCase()) c = c * 26 + (ch.charCodeAt(0) - 64); return c - 1; };
  let rAuto = -1;
  for (const rm of x.matchAll(reTag("row"))) {
    const rAttr = (rm[1].match(/\br="(\d+)"/) || [])[1];
    const r = rAttr ? +rAttr - 1 : rAuto + 1; rAuto = r;
    const row = (grid[r] = grid[r] || []);
    let cAuto = -1;
    for (const cm of String(rm[2] || "").matchAll(reTag("c"))) {
      const attrs = cm[1], body = cm[2] || "", ref = (attrs.match(/\br="([A-Za-z]+)\d*"/) || [])[1];
      const ci = ref ? col(ref) : cAuto + 1; cAuto = ci;
      const t = (attrs.match(/\bt="(\w+)"/) || [])[1];
      const v = (body.match(new RegExp(`<${T("v")}\\b[^>]*>([\\s\\S]*?)<\\/${T("v")}>`)) || [])[1];
      const is = (body.match(new RegExp(`<${T("is")}\\b[^>]*>([\\s\\S]*?)<\\/${T("is")}>`)) || [])[1];
      let val = "";
      if (t === "s") val = ss[+v] ?? "";
      else if (t === "inlineStr") val = textosT(is);
      else if (t === "str" || t === "e" || t === "d") val = xmlDec(v || "");
      else if (t === "b") val = v === "1";
      else if (v != null && v !== "") { const n = Number(v); val = isFinite(n) ? n : xmlDec(v); }
      row[ci] = val;
    }
  }
  for (let i = 0; i < grid.length; i++) grid[i] = grid[i] || [];
  return grid;
}
// lê o relatório: usa a aba que tiver o cabeçalho Data/Quantidade/Total (senão a primeira, com colunas padrão)
function analisaPlanilha(buf) {
  const abas = readXlsx(buf, true);
  const comCab = abas.find((g) => g.slice(0, 40).some((r) => { const n = r.map((c) => norm(c)); return n.some((c) => c.startsWith("data")) && n.some((c) => /quantidade|qtd|qtde/.test(c)) && n.some((c) => /^total\b/.test(c)); }));
  return aggregateAnalitico(comCab || abas[0]);
}
// estrutura da planilha para o log, sem números de venda: só os textos das primeiras linhas
function estruturaPlanilha(grid) {
  const linhas = grid.slice(0, 12).map((r, i) => `${i + 1}: ${r.map((c) => (typeof c === "number" ? "#" : String(c).slice(0, 25))).join(" | ")}`);
  return `${grid.length} linhas · ${linhas.join(" // ")}`.slice(0, 1500);
}

// ── Relatório Analítico → resumo (mesmas regras do importador do app: vParseAnalitico) ──
function numBR(v) {
  if (typeof v === "number") return v;
  let s = String(v == null ? "" : v).replace(/R\$\s?/g, "").replace(/\s/g, "");
  if (!s) return 0;
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s) || /,\d{1,2}$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
  const n = parseFloat(s); return isFinite(n) ? n : 0;
}
function isoData(v) {
  if (typeof v === "number" && v > 30000 && v < 80000) return new Date(Math.round((v - 25569) * 864e5)).toISOString().slice(0, 10);
  const s = String(v || "").trim();
  let m = s.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/); if (m) return `${m[3].length === 2 ? "20" + m[3] : m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  m = s.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/); if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  return null;
}
function aggregateAnalitico(grid) {
  let hi = -1, cD = 0, cP = 1, cQ = 2, cU = 3, cT = 4;
  for (let i = 0; i < Math.min(grid.length, 40); i++) {
    const row = grid[i].map((c) => norm(c));
    const di = row.findIndex((c) => c === "data" || c.startsWith("data")), qi = row.findIndex((c) => /quantidade|qtd|qtde/.test(c)), ti = row.findIndex((c) => /^total\b/.test(c));
    if (di > -1 && qi > -1 && ti > -1) { hi = i; cD = di; cP = row.findIndex((c) => /produto|descri|item|ingresso/.test(c)); if (cP < 0) cP = di + 1; cQ = qi; cT = ti; cU = row.findIndex((c) => /unit/.test(c)); break; }
  }
  // sem cabeçalho reconhecível: mesmas colunas padrão do importador do app (Data, Produto, Qtd, -, Total)
  if (hi < 0) log(`  aviso: cabeçalho não encontrado — usando colunas padrão do relatório (Data · Produto · Quantidade · Valor · Total). Planilha: ${estruturaPlanilha(grid)}`);
  const out = { fonte: "ticketmaker", total: 0, valorTotal: 0, cortesias: 0, emitidos: 0, totalBruto: 0, porDia: {}, porTipo: {}, porTipoTodos: {}, porSetor: {}, cortesiasPorTipo: {}, linhas: 0 };
  let cur = null, ruins = 0, totalPlanilha = null;
  for (let i = hi + 1; i < grid.length; i++) {
    const r = grid[i], d = isoData(r[cD]); if (d) cur = d;
    const prod = String(r[cP] ?? "").trim(), a = String(r[cD] ?? "").trim();
    // linha "Total" geral do próprio relatório (não o Sub-total do dia): guardada para conferência
    if ((/^total\b/i.test(prod) || /^total\b/i.test(a)) && !/sub/i.test(prod + a)) totalPlanilha = { q: numBR(r[cQ]), v: numBR(r[cT]) };
    if (!cur || !prod || !/\p{L}/u.test(prod) || /^(sub-?total|total)\b/i.test(prod) || /^(sub-?total|total)\b/i.test(a)) continue;
    const q = numBR(r[cQ]), v = numBR(r[cT]); if (!q && !v) continue;
    out.linhas++;
    // conferência linha a linha: quantidade inteira e, havendo valor unitário, quantidade × unitário = total
    const u = cU >= 0 ? numBR(r[cU]) : 0;
    if (!Number.isInteger(q) || q < 0 || (u > 0 && Math.abs(q * u - v) > Math.max(1, v * 0.02))) ruins++;
    if (/cortesia/i.test(prod)) { out.cortesias += q; out.cortesiasPorTipo[prod] = (out.cortesiasPorTipo[prod] || 0) + q; continue; } // regra do app: cortesia não é ingresso vendido
    const D = (out.porDia[cur] = out.porDia[cur] || { qtd: 0, valor: 0, cortesias: 0 });
    D.qtd += q; D.valor = Math.round((D.valor + v) * 100) / 100;
    const T = (out.porTipo[prod] = out.porTipo[prod] || { qtd: 0, valor: 0 }); T.qtd += q; T.valor = Math.round((T.valor + v) * 100) / 100;
    out.total += q; out.valorTotal = Math.round((out.valorTotal + v) * 100) / 100;
  }
  out.porTipoTodos = JSON.parse(JSON.stringify(out.porTipo));
  out.emitidos = out.total + out.cortesias; out.totalBruto = out.emitidos;
  if (!out.linhas) { log(`  planilha: ${estruturaPlanilha(grid)}`); throw new Error("Relatório sem linhas de venda reconhecidas — nada gravado"); }
  // dados financeiros: só grava se os números baterem
  if (ruins > 0) { log(`  planilha: ${estruturaPlanilha(grid)}`); throw new Error(`${ruins} de ${out.linhas} linhas com quantidade × valor que não fecha — leitura da planilha não confiável, nada gravado`); }
  if (totalPlanilha) {
    const okQ = Math.abs(totalPlanilha.q - out.emitidos) < 0.5 || Math.abs(totalPlanilha.q - out.total) < 0.5, okV = Math.abs(totalPlanilha.v - out.valorTotal) < 0.05;
    if (!okQ || !okV) { log(`  planilha: ${estruturaPlanilha(grid)}`); throw new Error(`a soma lida (${out.emitidos} ingressos, R$ ${out.valorTotal}) não bate com a linha Total do relatório (${totalPlanilha.q}, R$ ${totalPlanilha.v}) — nada gravado`); }
    out.conferido = true;
  }
  return out;
}

// ── navegador ───────────────────────────────────────────────────────────────
async function textos(page) {
  return page.evaluate(() => [...document.querySelectorAll("button,a,[role=menuitem],[role=button],li")].filter((e) => e.offsetParent).map((e) => (e.innerText || "").trim().replace(/\s+/g, " ")).filter((t) => t && t.length < 60).slice(0, 80));
}
// se uma janela (ex.: "Meus eventos", que o painel abre sozinho alguns segundos depois de carregar) ficar na
// frente do que o robô quer clicar, esta função é chamada para resolvê-la antes de tentar de novo
let tratarBloqueio = null;
// tour de boas-vindas / avisos do painel (botões "Pular", "Próximo", "Fechar"...): fecha sem mexer em nada
async function fechaSobreposicoes(page) {
  let fechou = false;
  for (let k = 0; k < 4; k++) {
    const b = page.getByRole("button", { name: /^\s*(pular( tour)?|skip|fechar( tour)?|n[aã]o mostrar|entendi|ok, entendi|concluir|finalizar)\s*$/i })
      .or(page.locator('.shepherd-cancel-icon, .introjs-skipbutton, .driver-popover-close-btn, .tour-close, [data-role="end"]')).first();
    if (!(await b.isVisible().catch(() => false))) break;
    const t = limpa(await b.innerText().catch(() => ""), 30);
    await b.click({ timeout: 3000 }).catch(() => b.evaluate((x) => x.click()).catch(() => {}));
    log(`  fechou aviso/tour do painel${t ? ` ("${t}")` : ""}`);
    fechou = true;
    await page.waitForTimeout(800);
  }
  if (!fechou && !(await janelaEventos(page).isVisible().catch(() => false))) await page.keyboard.press("Escape").catch(() => {});
  return fechou;
}
class PaginaMudou extends Error {}
async function clicaTexto(page, re, rotulo, { timeout = 15000, opcional = false } = {}) {
  const alvos = [page.getByRole("button", { name: re }), page.getByRole("link", { name: re }), page.getByRole("menuitem", { name: re }), page.getByText(re)];
  let fim = Date.now() + timeout, bloqueios = 0;
  while (Date.now() < fim) {
    for (const loc of alvos) {
      const n = await loc.count().catch(() => 0);
      for (let i = 0; i < n; i++) {
        const el = loc.nth(i); if (!(await el.isVisible().catch(() => false))) continue;
        try { await el.click({ timeout: 8000 }); dbg(`clicou: ${rotulo}`); return true; }
        catch (e) {
          if (!/intercepts pointer events/i.test(e.message)) throw e;
          bloqueios++;
          const quem = (String(e.message).match(/(<[^>]{0,160}>)[^\n]*intercepts pointer events/) || [])[1] || "?";
          log(`  algo está na frente de "${rotulo}": ${quem}`);
          const antes = page.url();
          // 1) tour/aviso do painel ("Pular", "Próximo"...): fecha
          await fechaSobreposicoes(page);
          // 2) janela Meus eventos: escolhe o evento nela
          if (tratarBloqueio && (await janelaEventos(page).isVisible().catch(() => false))) await tratarBloqueio();
          if (page.url() !== antes) throw new PaginaMudou(`a página mudou ao resolver a janela (antes de "${rotulo}")`);
          // 3) se ainda assim estiver coberto, clica direto no elemento (sem passar pela camada da frente)
          if (bloqueios >= 2) {
            await el.evaluate((x) => x.click());
            log(`  clicou direto em "${rotulo}"`);
            return true;
          }
          fim = Date.now() + timeout;
        }
      }
    }
    await page.waitForTimeout(500);
  }
  if (opcional) return false;
  log(`  não achei "${rotulo}". Botões/links visíveis: ${JSON.stringify(await textos(page))}`);
  throw new Error(`Não encontrei "${rotulo}" na página (${new URL(page.url()).pathname})`);
}
// campo do código: o específico, se houver; senão o único campo de texto visível da tela de verificação
const campoCodigo = (page) => page.locator('input[autocomplete="one-time-code"], input[name*="cod" i], input[name*="token" i], input[inputmode="numeric"], input[placeholder*="0"], input[type="text"]:visible, input[type="tel"]:visible, input[type="number"]:visible').first();
async function pedeCodigo(page) {
  if (await page.getByText(/verifica[cç][aã]o em duas etapas|c[oó]digo de verifica[cç][aã]o/i).first().isVisible().catch(() => false)) return true;
  return false;
}
async function enviaCodigo(page) {
  if (!TM_CODIGO || TM_CODIGO.length < 4) return false;
  await campoCodigo(page).fill(TM_CODIGO);
  const v = page.getByRole("button", { name: /verificar|confirmar|continuar|validar/i }).first();
  if (await v.isVisible().catch(() => false)) await v.click(); else await campoCodigo(page).press("Enter");
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(2500);
  if (await pedeCodigo(page)) throw new Error("Código de verificação recusado (errado ou vencido). Rode de novo sem código para receber outro.");
  log("  código de verificação aceito — este acesso fica lembrado");
  return true;
}
class PrecisaCodigo extends Error {}
async function login(page, sessao) {
  // 1) sessão guardada: tenta entrar direto (ou continuar a verificação pendente)
  await page.goto((sessao && sessao.url) || TM_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(1500);
  if (await pedeCodigo(page)) { if (await enviaCodigo(page)) return; throw new PrecisaCodigo(); }
  const senha = page.locator('input[type="password"]').first();
  // código pedido há menos de 2 h e ainda sem resposta: não faz login de novo (evita mandar um e-mail novo a cada rodada)
  if (!TM_CODIGO && sessao && sessao.url && sessao.atualizado && Date.now() - new Date(sessao.atualizado).getTime() < 2 * 3600e3) throw new PrecisaCodigo();
  if (!(await senha.isVisible().catch(() => false))) {
    const temMenu = await page.getByText(/meus eventos|relat[oó]rios|dashboard/i).first().isVisible().catch(() => false);
    if (temMenu) { log("  sessão guardada ainda válida"); return; }
    await page.goto(TM_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
    if (!(await senha.isVisible().catch(() => false))) {
      await clicaTexto(page, /^(entrar|login|acessar)$/i, "Entrar", { opcional: true, timeout: 4000 });
      await senha.waitFor({ state: "visible", timeout: 20000 });
    }
  }
  // 2) formulário de login (campo "Login" + "Senha"; marca "Manter conectado")
  const user = page.locator('input[type="email"], input[name*="login" i], input[name*="user" i], input[name*="mail" i], input[type="text"]').first();
  await user.fill(TM_LOGIN); await senha.fill(TM_SENHA);
  const manter = page.getByText(/manter conectado|lembrar/i).first();
  if (await manter.isVisible().catch(() => false)) {
    const cb = page.locator('input[type="checkbox"]').first();
    if (!(await cb.isChecked().catch(() => true))) await cb.check({ force: true }).catch(() => manter.click().catch(() => {}));
  }
  dbg("formulário de login preenchido");
  const btn = page.getByRole("button", { name: /^\s*(entrar|acessar|login|continuar)\s*$/i }).first();
  if (await btn.isVisible().catch(() => false)) await btn.click(); else await senha.press("Enter");
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(2500);
  if (await pedeCodigo(page)) { if (await enviaCodigo(page)) return; throw new PrecisaCodigo(); }
  if (await senha.isVisible().catch(() => false)) {
    const msg = await page.locator("text=/inv[aá]lid|incorret|erro|captcha|n[aã]o encontrad/i").first().innerText().catch(() => "");
    throw new Error("Login não concluído" + (msg ? `: ${msg.slice(0, 120)}` : " (confira TM_LOGIN/TM_SENHA)"));
  }
  log("  login ok");
}
// ── navegação no painel ─────────────────────────────────────────────────────
// Como o painel funciona (visto no site): o evento ativo fica guardado na conta. O nome dele aparece no
// título do relatório ("Analítico de Vendas - Pagode dos Desejos"). Para trocar de evento usa-se o botão
// "Meus eventos" (abre a janela #modalSelecionarEvento). A barra lateral #filterSidebar do Dashboard
// também é um "dialog", mas é só de filtros — é ignorada.
const SEM_FILTRO = ':not(.offcanvas):not([id*="filter" i])';
const janelaEventos = (page) => page.locator(`#modalSelecionarEvento:visible, .modal.show:visible${SEM_FILTRO}, [role="dialog"]:visible${SEM_FILTRO}`).first();
// rótulo de botão/menu: aceita ícones e espaços em volta (ex.: "⬇ Exportar", "Relatórios ⌄")
const rotulo = (txt) => new RegExp(`^[^\\p{L}\\p{N}]*${txt.replace(/ /g, "\\s+")}[^\\p{L}\\p{N}]*$`, "iu");
const limpa = (s, n = 1500) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);

// retrato da tela para o log quando algo não sai como esperado (só rótulos e títulos — nada de tabelas)
async function retrato(page, onde) {
  const r = await page.evaluate(() => {
    const vis = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
    const t = (e) => (e.innerText || e.value || e.getAttribute("placeholder") || e.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 50);
    return {
      titulos: [...document.querySelectorAll("h1,h2,h3,h4,h5,.page-title,.card-title,.modal-title")].filter(vis).map(t).filter(Boolean).slice(0, 12),
      janelas: [...document.querySelectorAll('[role="dialog"],.modal,.offcanvas')].filter(vis).map((e) => `${e.id ? "#" + e.id : e.className.toString().slice(0, 40)}`),
      botoes: [...document.querySelectorAll("button,a,[role=button],[role=menuitem]")].filter(vis).map(t).filter((x) => x && x.length < 45).slice(0, 60),
    };
  }).catch((e) => ({ erro: e.message }));
  log(`  [tela ${onde}] endereço: ${new URL(page.url()).pathname} | ${JSON.stringify(r)}`);
}

// nome do evento ativo, lido do título do relatório ("Analítico de Vendas - <evento>")
async function eventoDoRelatorio(page) {
  const el = page.getByText(/anal[ií]tico de vendas\s*[-–—]\s*\S/i).first();
  if (!(await el.waitFor({ state: "visible", timeout: 15000 }).then(() => true).catch(() => false))) return null;
  const t = limpa(await el.innerText().catch(() => ""), 200);
  const m = t.match(/anal[ií]tico de vendas\s*[-–—]\s*(.+)$/i);
  return m ? m[1].trim() : null;
}

async function abreRelatorio(page) {
  await fechaSobreposicoes(page);
  // se o link do relatório já está na página (menu), vai direto pelo endereço dele — não depende de cliques no menu
  const href = await page.evaluate(() => {
    const a = [...document.querySelectorAll("a[href]")].find((x) => /^\W*anal[ií]tico de vendas\W*$/i.test((x.textContent || "").replace(/\s+/g, " ").trim()));
    const h = a && a.getAttribute("href");
    return h && !/^(#|javascript:)/i.test(h) ? new URL(h, location.href).href : null;
  }).catch(() => null);
  if (href) {
    await page.goto(href, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1500);
    dbg(`relatório aberto pelo endereço: ${new URL(page.url()).pathname}`);
    return;
  }
  await clicaTexto(page, rotulo("relat[oó]rios"), "Relatórios");
  await page.waitForTimeout(800);
  await clicaTexto(page, rotulo("anal[ií]tico de vendas"), "Analítico de Vendas");
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1500);
  dbg(`relatório aberto: ${new URL(page.url()).pathname}`);
}

// escolhe o evento dentro da janela "Meus eventos" (lista de cartões/linhas, <select> ou combo com busca)
async function selecionaNaJanela(page, ev, nomeRe) {
  const jan = janelaEventos(page);
  const temData = (s) => !ev.tmData || String(s).includes(ev.tmData);
  // espera a janela carregar algo com o nome (lista pode vir depois)
  const fim = Date.now() + 20000;
  while (Date.now() < fim) {
    const txt = await jan.innerText().catch(() => "");
    const nOpt = await jan.locator("select option").count().catch(() => 0);
    if (nomeRe.test(txt) || nOpt > 1) break;
    await page.waitForTimeout(700);
  }
  const idJan = await jan.getAttribute("id").catch(() => null);
  log(`  janela de eventos: ${idJan ? "#" + idJan + " | " : ""}${limpa(await jan.innerText().catch(() => ""), 1200)}`);

  // (0) janela real do Ticket Maker: "Selecione o evento e a empresa para continuar" — primeiro a Empresa
  //     (ex.: AGÊNCIA LAB), aí o campo Evento carrega os eventos dela; depois "Selecionar".
  //     Os campos são <select> com visual select2: o valor é escolhido direto no <select> + evento "change".
  await escolheEmpresa(page, jan, ev);

  // (a) <select> com os eventos
  const sels = jan.locator("select");
  for (let i = 0, n = await sels.count().catch(() => 0); i < n; i++) {
    const opts = await sels.nth(i).locator("option").evaluateAll((os) => os.map((o) => ({ v: o.value, t: (o.textContent || "").replace(/\s+/g, " ").trim() })));
    const comNome = opts.filter((o) => nomeRe.test(o.t));
    if (!comNome.length) continue;
    const alvo = comNome.filter((o) => temData(o.t));
    let escolhido = alvo.length ? alvo[0] : comNome.length === 1 ? comNome[0] : null;
    if (!escolhido) {
      // vários com o mesmo nome e sem data no texto: tenta o mais recente (maior código) ainda não tentado;
      // a conferência das datas das vendas, depois de exportar, confirma se é a edição certa
      ev._tentados = ev._tentados || new Set();
      const ord = comNome.filter((o) => !ev._tentados.has(o.v)).sort((a, b) => (parseFloat(b.v) || 0) - (parseFloat(a.v) || 0));
      if (!ord.length) throw new Error(`nenhum dos ${comNome.length} eventos "${ev.tmEvento}" é da edição ${ev.tmData}`);
      escolhido = ord[0];
      log(`  ${comNome.length} eventos com esse nome e sem data na lista — tentando o mais recente (código ${escolhido.v}); as datas das vendas confirmam`);
    }
    if (ev._tentados) ev._tentados.add(escolhido.v);
    await defineSelect(sels.nth(i), escolhido.v);
    log(`  escolhido na lista: ${escolhido.t}`);
    return confirmaJanela(page);
  }

  // (b) combo com busca (select2 / choices / ng-select): abre e procura a opção
  const combo = jan.locator('[role="combobox"], .select2-selection, .choices, .ng-select, .vs__dropdown-toggle').first();
  if (!nomeRe.test(await jan.innerText().catch(() => "")) && (await combo.isVisible().catch(() => false))) {
    await combo.click().catch(() => {});
    const campo = page.locator('.select2-search__field:visible, .choices__input--cloned:visible, .ng-input input:visible, input[role="combobox"]:visible').first();
    if (await campo.isVisible().catch(() => false)) await campo.fill(ev.tmEvento).catch(() => {});
    await page.waitForTimeout(1500);
    const ops = page.locator('.select2-results__option, [role="option"], [role="treeitem"]').filter({ hasText: nomeRe });
    const lista = [];
    for (let i = 0, n = await ops.count().catch(() => 0); i < n; i++) lista.push({ el: ops.nth(i), t: limpa(await ops.nth(i).innerText().catch(() => ""), 160) });
    if (lista.length) {
      const alvo = lista.filter((o) => temData(o.t));
      const escolhido = alvo.length ? alvo[0] : lista.length === 1 ? lista[0] : null;
      if (!escolhido) throw new Error(`Há ${lista.length} eventos "${ev.tmEvento}" e nenhum com a data "${ev.tmData}": ${lista.map((o) => o.t).join(" | ")}`);
      await escolhido.el.click();
      log(`  escolhido na lista: ${escolhido.t}`);
      return confirmaJanela(page);
    }
  }

  // (c) campo de busca livre (ignora campos só-leitura, como o filtro de período)
  if (!nomeRe.test(await jan.innerText().catch(() => ""))) {
    const campos = jan.locator('input:not([readonly]):not([disabled]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="date"])');
    for (let i = 0, n = await campos.count().catch(() => 0); i < n; i++) {
      const c = campos.nth(i);
      if (!(await c.isVisible().catch(() => false))) continue;
      if (!(await c.fill(ev.tmEvento, { timeout: 5000 }).then(() => true).catch(() => false))) continue;
      await c.press("Enter").catch(() => {});
      dbg(`digitou o nome no campo ${i + 1} da janela`);
      if (await jan.getByText(nomeRe).first().waitFor({ state: "visible", timeout: 8000 }).then(() => true).catch(() => false)) break;
    }
  }

  // (d) lista de cartões/linhas com o nome
  const cands = jan.getByText(nomeRe);
  const opcoes = [];
  for (let i = 0, n = await cands.count().catch(() => 0); i < n; i++) {
    const el = cands.nth(i); if (!(await el.isVisible().catch(() => false))) continue;
    // sobe até a "linha" do evento: para antes de um bloco que já contenha outro evento com o mesmo nome
    const bloco = await el.evaluate((e, src) => {
      const re = new RegExp(src, "gi"); let x = e, best = e;
      for (let k = 0; k < 6 && x.parentElement; k++) {
        const p = x.parentElement, t = p.innerText || "";
        if ((t.match(re) || []).length > 1 || t.length > 300) break;
        best = p; x = p;
      }
      best.setAttribute("data-tm-linha", "1");
      return (best.innerText || "").replace(/\s+/g, " ").slice(0, 160);
    }, nomeRe.source);
    opcoes.push({ el, bloco });
  }
  if (!opcoes.length) { await retrato(page, "janela sem o evento"); throw new Error(`Evento "${ev.tmEvento}" não aparece na janela Meus eventos`); }
  const alvo = opcoes.filter((o) => temData(o.bloco));
  const escolhido = alvo.length ? alvo[0] : opcoes.length === 1 ? opcoes[0] : null;
  if (!escolhido) throw new Error(`Há ${opcoes.length} eventos "${ev.tmEvento}" e nenhum com a data "${ev.tmData}": ${opcoes.map((o) => o.bloco.slice(0, 60)).join(" | ")}`);
  if (!alvo.length) log(`  data "${ev.tmData}" não aparece na janela; só existe um "${ev.tmEvento}" — usando ele.`);
  log(`  escolhido na janela: ${escolhido.bloco}`);
  await escolhido.el.click();
  await page.waitForTimeout(1200);
  // se a linha tem botão próprio (Acessar/Selecionar) e a janela segue aberta, usa ele
  if (await jan.isVisible().catch(() => false)) {
    const b = escolhido.el.locator('xpath=ancestor-or-self::*[@data-tm-linha="1"]').locator("button, a").first();
    if (await b.isVisible().catch(() => false)) { await b.click().catch(() => {}); dbg("clicou no botão da linha do evento"); await page.waitForTimeout(1200); }
  }
  return confirmaJanela(page);
}
// escolhe a opção de um <select> como o usuário faria (funciona mesmo escondido atrás do select2)
async function defineSelect(sel, valor) {
  const ok = await sel.evaluate((el, v) => {
    el.disabled = false; el.value = v;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return el.value === v;
  }, valor);
  if (!ok) throw new Error(`não consegui escolher a opção ${valor}`);
}
const opcoesDe = (sel) => sel.locator("option").evaluateAll((os) => os.map((o) => ({ v: o.value, t: (o.textContent || "").replace(/\s+/g, " ").trim() })));
const ehPlaceholder = (o) => !o.v || /^selecione|^escolha|^--/i.test(o.t);
// campo Empresa da janela: escolhe a empresa (tmEmpresa no evento, ou a única disponível) e espera os eventos carregarem
async function escolheEmpresa(page, jan, ev) {
  const sels = jan.locator("select");
  const n = await sels.count().catch(() => 0);
  let selEmp = null, opsEmp = null;
  for (let i = 0; i < n; i++) {
    const ops = await opcoesDe(sels.nth(i)).catch(() => []);
    const campo = await sels.nth(i).evaluate((el) => {
      const lb = el.id && document.querySelector(`label[for="${el.id}"]`);
      return `${(lb && lb.innerText) || ""}|${el.name || ""}|${el.id || ""}`;
    }).catch(() => "");
    // o campo Evento também fala em "empresa" ("Selecione primeiro uma empresa"), por isso o critério é estrito
    if (ops.some((o) => /selecione a empresa/i.test(o.t)) || /^\s*empresa/i.test(campo) || /\|[^|]*(empresa|company)[^|]*\|?/i.test(campo.slice(campo.indexOf("|")))) { selEmp = sels.nth(i); opsEmp = ops; break; }
  }
  if (!selEmp) return false;   // janela sem campo Empresa
  const reais = opsEmp.filter((o) => !ehPlaceholder(o));
  log(`  empresas disponíveis: ${JSON.stringify(reais.map((o) => o.t))}`);
  let emp = null;
  if (ev.tmEmpresa) emp = reais.find((o) => norm(o.t).includes(norm(ev.tmEmpresa)));
  else if (reais.length === 1) emp = reais[0];
  if (!emp) throw new Error(ev.tmEmpresa ? `empresa "${ev.tmEmpresa}" não está na lista` : `há ${reais.length} empresas — informe tmEmpresa no evento`);
  const atual = await selEmp.evaluate((el) => el.value).catch(() => "");
  if (atual !== emp.v) await defineSelect(selEmp, emp.v);
  log(`  empresa escolhida: ${emp.t}`);
  // espera o campo Evento receber os eventos da empresa (carrega do servidor)
  const fim = Date.now() + 25000;
  while (Date.now() < fim) {
    let total = 0;
    for (let i = 0; i < n; i++) {
      if (await sels.nth(i).evaluate((el, e) => el === e, await selEmp.elementHandle()).catch(() => false)) continue;
      total += (await opcoesDe(sels.nth(i)).catch(() => [])).filter((o) => !ehPlaceholder(o)).length;
    }
    if (total > 0) break;
    await page.waitForTimeout(700);
  }
  const carregou = async () => {
    for (let i = 0; i < n; i++) {
      if (await sels.nth(i).evaluate((el, e) => el === e, await selEmp.elementHandle()).catch(() => false)) continue;
      if ((await opcoesDe(sels.nth(i)).catch(() => [])).some((o) => !ehPlaceholder(o))) return true;
    }
    return false;
  };
  if (!(await carregou())) {
    // plano B: escolhe a empresa clicando, como uma pessoa (caixa select2 ao lado do <select>)
    log("  os eventos não carregaram — escolhendo a empresa pela caixa da tela");
    const caixa = selEmp.locator('xpath=following-sibling::*[contains(@class,"select2")][1]').locator(".select2-selection, [role=combobox]").first();
    await caixa.click({ timeout: 5000 }).catch(() => {});
    await page.locator('.select2-results__option, [role="option"], [role="treeitem"]').filter({ hasText: emp.t }).first().click({ timeout: 8000 }).catch(() => {});
    const f2 = Date.now() + 20000;
    while (Date.now() < f2 && !(await carregou())) await page.waitForTimeout(700);
  }
  // mostra no log os eventos disponíveis (só nomes)
  for (let i = 0; i < n; i++) {
    const ops = (await opcoesDe(sels.nth(i)).catch(() => [])).filter((o) => !ehPlaceholder(o));
    if (ops.length && !ops.some((o) => o.v === emp.v)) log(`  eventos da empresa: ${JSON.stringify(ops.map((o) => o.t)).slice(0, 900)}`);
  }
  return true;
}
async function confirmaJanela(page) {
  const jan = janelaEventos(page);
  await page.waitForTimeout(800);
  if (await jan.isVisible().catch(() => false)) {
    const ok = jan.getByRole("button", { name: /selecionar|confirmar|acessar|entrar|abrir|trocar|alterar|aplicar|^ok$|^ir$/i }).first();
    if (await ok.isVisible().catch(() => false)) { await ok.click(); dbg("confirmou a seleção do evento"); }
  }
  await jan.waitFor({ state: "hidden", timeout: 15000 }).catch(() => log("  aviso: a janela de eventos continuou aberta"));
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1500);
}

// garante que o relatório aberto é o do evento pedido (troca de evento se precisar) — nunca exporta outro evento
// data do evento a partir de tmData ("12/12" ou "12/12/2026"); sem ano = a ocorrência mais próxima (até 30 dias atrás)
function dataEvento(tmData) {
  const m = String(tmData || "").match(/(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/); if (!m) return null;
  const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);   // horário da Bahia
  const mk = (a) => `${a}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  if (m[3]) return mk(m[3].length === 2 ? "20" + m[3] : m[3]);
  const ano = +hoje.slice(0, 4), lim = new Date(Date.parse(hoje) - 30 * 864e5).toISOString().slice(0, 10);
  return mk(ano) >= lim ? mk(ano) : mk(ano + 1);
}
// data do evento com o ano certo: tmData com ano ("12/12/2026") vale direto; sem ano, usa o ano das vendas já
// gravadas (o evento acontece no dia da última venda ou depois); sem vendas, a ocorrência mais próxima
function dataEventoFixa(ev, ant) {
  const m = String((ev && ev.tmData) || "").match(/(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/); if (!m) return null;
  const mk = (a) => `${a}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  if (m[3]) return mk(m[3].length === 2 ? "20" + m[3] : m[3]);
  const dias = Object.keys((ant && ant.porDia) || {}).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  const ult = dias[dias.length - 1];
  if (ult) { let a = +ult.slice(0, 4); if (mk(a) < ult) a++; return mk(a); }
  return dataEvento(ev.tmData);
}
const somaDias = (iso, n) => new Date(Date.parse(iso) + n * 864e5).toISOString().slice(0, 10);
// a planilha é da edição certa? (o título do relatório não traz a data): vendas não podem passar do dia do
// evento, e a última venda tem que ser recente (edições antigas param de vender meses antes)
function confereEdicao(agg, ev) {
  const D = dataEvento(ev.tmData); if (!D) return null;
  const dias = Object.keys(agg.porDia).sort(); if (!dias.length) return "planilha sem vendas";
  const ult = dias[dias.length - 1], hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  if (ult > somaDias(D, 1)) return `há vendas em ${ult}, depois do evento (${D})`;
  const ref = hoje < D ? hoje : D;
  if (ult < somaDias(ref, -45)) return `última venda em ${ult}, muito antes de ${ref}`;
  return null;
}

const ESPERA_JANELA = +process.env.TM_ESPERA_JANELA || 10000;   // o painel abre "Meus eventos" sozinho alguns segundos após carregar
async function abreRelatorioDoEvento(page, ev, { forcarTroca = false } = {}) {
  const nomeRe = new RegExp(esc(ev.tmEvento).replace(/\s+/g, "\\s+"), "i");
  // janela de eventos aberta pelo painel: escolhe o evento nela; se não der, fecha e segue
  // (o título do relatório e a conferência da edição decidem se o evento ativo serve)
  const resolveJanela = async () => {
    try { await selecionaNaJanela(page, ev, nomeRe); }
    catch (e) {
      log(`  não escolhi na janela de eventos (${e.message}) — fechando e conferindo o evento ativo`);
      await janelaEventos(page).locator('.btn-close, [data-bs-dismiss="modal"], [data-dismiss="modal"], button[aria-label*="fechar" i], button[aria-label*="close" i]').first().click({ timeout: 3000 }).catch(() => page.keyboard.press("Escape"));
      await page.waitForTimeout(1000);
    }
  };
  tratarBloqueio = resolveJanela;
  try {
    if (!forcarTroca && (await janelaEventos(page).waitFor({ state: "visible", timeout: ESPERA_JANELA }).then(() => true).catch(() => false))) {
      dbg("janela de eventos abriu sozinha");
      await resolveJanela();
    }
    return await abreRelatorioDoEventoPasso2(page, ev, nomeRe, forcarTroca);
  } catch (e) { tratarBloqueio = null; throw e; }   // segue ativo durante a exportação; main() limpa depois
}
async function abreRelatorioDoEventoPasso2(page, ev, nomeRe, forcarTroca) {
  await abreRelatorio(page);
  let atual = await eventoDoRelatorio(page);
  dbg(`evento ativo no painel: ${atual}`);
  if (!atual || !nomeRe.test(atual) || forcarTroca) {
    log(`  evento ativo no painel: "${atual || "?"}" — trocando para "${ev.tmEvento}" em Meus eventos`);
    const gancho = tratarBloqueio; tratarBloqueio = null;   // aqui a janela é aberta de propósito
    if (!(await janelaEventos(page).isVisible().catch(() => false))) await clicaTexto(page, /meus eventos/i, "Meus eventos");
    if (!(await janelaEventos(page).waitFor({ state: "visible", timeout: 15000 }).then(() => true).catch(() => false))) {
      await retrato(page, "após Meus eventos"); throw new Error("A janela Meus eventos não abriu");
    }
    await selecionaNaJanela(page, ev, nomeRe);
    tratarBloqueio = gancho;
    await abreRelatorio(page);
    atual = await eventoDoRelatorio(page);
    if (!atual || !nomeRe.test(atual)) { await retrato(page, "relatório"); throw new Error(`O relatório aberto é de "${atual || "?"}", não de "${ev.tmEvento}" — nada gravado`); }
  }
  log(`  relatório: Analítico de Vendas - ${atual}`);
}

async function exportaAnalitico(page) {
  await clicaTexto(page, rotulo("gerar relat[oó]rio"), "Gerar Relatório");
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(2500);
  const dl = page.waitForEvent("download", { timeout: 60000 });
  dl.catch(() => {});
  await clicaTexto(page, rotulo("exportar"), "Exportar");
  // alguns painéis abrem um menu (Excel/PDF/CSV) antes de baixar
  await clicaTexto(page, /excel|xlsx/i, "Excel", { opcional: true, timeout: 3000 });
  const d = await dl;
  const f = path.join(os.tmpdir(), `tm-${Date.now()}.xlsx`);
  await d.saveAs(f);
  dbg(`planilha baixada: ${d.suggestedFilename()}`);
  return fs.readFileSync(f);
}

async function main() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) throw new Error("Faltam SUPABASE_URL/SUPABASE_SERVICE_KEY");
  const config = await getConfig();
  const todos = (config.eventos || []).filter((e) => e && e.fonte === "ticketmaker");
  // evento que já aconteceu (passou 1 dia da data) não é mais sincronizado: os números finais ficam como estão
  const hojeBA = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  const eventos = todos.filter((ev) => {
    const D = dataEventoFixa(ev, (config.resultados || {})[ev.id_event]);
    if (D && hojeBA > somaDias(D, 1)) { log(`Evento ${ev.id_event}: já aconteceu (${D}) — sincronização encerrada, números finais mantidos.`); return false; }
    return true;
  });
  if (!eventos.length) { log("Nenhum evento Ticket Maker em andamento. Nada a fazer."); return; }
  if (!TM_LOGIN || !TM_SENHA) throw new Error("Faltam os secrets TM_LOGIN e TM_SENHA no GitHub");
  const sessao = await lerSessao();
  const { chromium } = require("playwright");
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ acceptDownloads: true, locale: "pt-BR", timezoneId: "America/Bahia", viewport: { width: 1440, height: 1000 },
    storageState: sessao && sessao.estado && sessao.estado.cookies ? sessao.estado : undefined });
  const page = await ctx.newPage();
  const mapa = {}, falhas = [];
  try {
    log("Entrando no painel Ticket Maker...");
    try { await login(page, sessao); }
    catch (e) {
      if (!(e instanceof PrecisaCodigo)) throw e;
      const pendente = sessao && sessao.url && !TM_CODIGO;
      if (!pendente) await gravarSessao(await ctx.storageState(), page.url());   // guarda a etapa pendente para o código valer
      throw new Error("A Ticket Maker pediu o código de verificação (1º acesso). Em Actions › Sync Ticket Maker › Run workflow, informe o código que chegou no e-mail.");
    }
    await gravarSessao(await ctx.storageState(), null);
    for (const ev of eventos) {
      log(`Evento ${ev.id_event} (${ev.nome || ev.tmEvento})...`);
      const ant = (config.resultados || {})[ev.id_event];
      try {
        if (!ev.tmEvento) throw new Error("falta tmEvento (nome do evento no painel)");
        // abre o relatório do evento e exporta; se uma janela trocar de página no meio, refaz do início (1 vez)
        const baixa = async (opc) => {
          for (let t = 0; ; t++) {
            try { await abreRelatorioDoEvento(page, ev, opc); return analisaPlanilha(await exportaAnalitico(page)); }
            catch (e) { if (!(e instanceof PaginaMudou) || t >= 1) throw e; log(`  ${e.message} — refazendo`); }
          }
        };
        let agg = await baixa();
        let erroEd = confereEdicao(agg, ev);
        if (erroEd) {
          log(`  a planilha parece ser de outra edição (${erroEd}) — escolhendo ${ev.tmData} em Meus eventos`);
          agg = await baixa({ forcarTroca: true });
          erroEd = confereEdicao(agg, ev);
          if (erroEd) throw new Error(`planilha não é da edição ${ev.tmData} (${erroEd}) — nada gravado`);
        }
        // trava de segurança: vendas de um evento não caem de uma rodada para outra; queda grande = planilha errada
        if (ant && ant.total > 0 && agg.total < ant.total * 0.9)
          throw new Error(`total caiu de ${ant.total} para ${agg.total} — parece outro evento/edição; nada gravado`);
        agg.atualizadoEm = new Date().toISOString();
        tratarBloqueio = null;
        mapa[ev.id_event] = agg;
        log(`  -> ${agg.total} vendidos${agg.cortesias ? ` + ${agg.cortesias} cortesias` : ""}, ${Object.keys(agg.porDia).length} dias de venda, ${Object.keys(agg.porTipo).length} tipos de ingresso${agg.conferido ? " — confere com a linha Total do relatório" : ""}`);
      } catch (e) {
        tratarBloqueio = null;
        const msg1 = String(e.message).split("\n")[0];
        log(`  FALHOU: ${msg1} — mantém os dados anteriores.`);
        await retrato(page, "na falha");
        falhas.push(`${ev.id_event}: ${msg1}`);
        if (ant) mapa[ev.id_event] = { ...ant, ultimoErro: { em: new Date().toISOString(), msg: msg1.slice(0, 200) } };
        await page.goto(TM_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
      }
    }
  } catch (e) {
    falhas.push(e.message);
    for (const ev of eventos) { const ant = (config.resultados || {})[ev.id_event]; if (ant && !mapa[ev.id_event]) mapa[ev.id_event] = { ...ant, ultimoErro: { em: new Date().toISOString(), msg: String(e.message).slice(0, 200) } }; }
  } finally {
    if (!falhas.length) { const st = await ctx.storageState().catch(() => null); if (st) await gravarSessao(st, null).catch(() => {}); }
    await browser.close();
  }
  if (Object.keys(mapa).length) await saveResultados(mapa);
  if (falhas.length) { console.error("ATENÇÃO — não atualizou:\n  " + falhas.join("\n  ")); process.exit(1); }
  log("Sincronização Ticket Maker concluída.");
}

if (require.main === module) main().catch((e) => { console.error("Erro fatal:", e.message); process.exit(1); });
module.exports = { readXlsx, aggregateAnalitico, analisaPlanilha, dataEventoFixa, numBR, isoData };
