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
function readXlsx(buf) {
  const z = unzip(buf);
  const ss = [];
  if (z["xl/sharedStrings.xml"]) {
    const x = z["xl/sharedStrings.xml"].toString("utf8");
    for (const m of x.matchAll(/<si>([\s\S]*?)<\/si>/g)) ss.push(xmlDec([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")));
  }
  const sheetName = Object.keys(z).filter((k) => /^xl\/worksheets\/sheet\d*\.xml$/.test(k)).sort()[0];
  if (!sheetName) throw new Error("Planilha exportada sem abas");
  const x = z[sheetName].toString("utf8"), grid = [];
  const col = (ref) => { let c = 0; for (const ch of ref.replace(/\d+/g, "")) c = c * 26 + (ch.charCodeAt(0) - 64); return c - 1; };
  for (const rm of x.matchAll(/<row[^>]*?r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g)) {
    const r = +rm[1] - 1, row = (grid[r] = grid[r] || []);
    for (const cm of rm[2].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1], body = cm[2] || "", ref = (attrs.match(/r="([A-Z]+\d+)"/) || [])[1]; if (!ref) continue;
      const t = (attrs.match(/t="(\w+)"/) || [])[1], v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1], is = (body.match(/<is>([\s\S]*?)<\/is>/) || [])[1];
      let val = "";
      if (t === "s") val = ss[+v] ?? "";
      else if (t === "inlineStr") val = xmlDec([...(is || "").matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((q) => q[1]).join(""));
      else if (t === "str" || t === "e") val = xmlDec(v || "");
      else if (v != null) val = Number(v);
      row[col(ref)] = val;
    }
  }
  for (let i = 0; i < grid.length; i++) grid[i] = grid[i] || [];
  return grid;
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
  if (hi < 0) throw new Error("Cabeçalho do Relatório Analítico não encontrado (Data · Produto · Quantidade · Total)");
  const out = { fonte: "ticketmaker", total: 0, valorTotal: 0, cortesias: 0, emitidos: 0, totalBruto: 0, porDia: {}, porTipo: {}, porTipoTodos: {}, porSetor: {}, cortesiasPorTipo: {}, linhas: 0 };
  let cur = null;
  for (let i = hi + 1; i < grid.length; i++) {
    const r = grid[i], d = isoData(r[cD]); if (d) cur = d;
    const prod = String(r[cP] ?? "").trim(), a = String(r[cD] ?? "").trim();
    if (!cur || !prod || /^(sub-?total|total)\b/i.test(prod) || /^(sub-?total|total)\b/i.test(a)) continue;
    const q = numBR(r[cQ]), v = numBR(r[cT]); if (!q && !v) continue;
    out.linhas++;
    if (/cortesia/i.test(prod)) { out.cortesias += q; out.cortesiasPorTipo[prod] = (out.cortesiasPorTipo[prod] || 0) + q; continue; } // regra do app: cortesia não é ingresso vendido
    const D = (out.porDia[cur] = out.porDia[cur] || { qtd: 0, valor: 0, cortesias: 0 });
    D.qtd += q; D.valor = Math.round((D.valor + v) * 100) / 100;
    const T = (out.porTipo[prod] = out.porTipo[prod] || { qtd: 0, valor: 0 }); T.qtd += q; T.valor = Math.round((T.valor + v) * 100) / 100;
    out.total += q; out.valorTotal = Math.round((out.valorTotal + v) * 100) / 100;
  }
  out.porTipoTodos = JSON.parse(JSON.stringify(out.porTipo));
  out.emitidos = out.total + out.cortesias; out.totalBruto = out.emitidos;
  if (!out.linhas) throw new Error("Relatório sem linhas de venda — nada gravado");
  return out;
}

// ── navegador ───────────────────────────────────────────────────────────────
async function textos(page) {
  return page.evaluate(() => [...document.querySelectorAll("button,a,[role=menuitem],[role=button],li")].filter((e) => e.offsetParent).map((e) => (e.innerText || "").trim().replace(/\s+/g, " ")).filter((t) => t && t.length < 60).slice(0, 80));
}
async function clicaTexto(page, re, rotulo, { timeout = 15000, opcional = false } = {}) {
  const alvos = [page.getByRole("button", { name: re }), page.getByRole("link", { name: re }), page.getByRole("menuitem", { name: re }), page.getByText(re)];
  const fim = Date.now() + timeout;
  while (Date.now() < fim) {
    for (const loc of alvos) {
      const n = await loc.count().catch(() => 0);
      for (let i = 0; i < n; i++) { const el = loc.nth(i); if (await el.isVisible().catch(() => false)) { await el.click(); dbg(`clicou: ${rotulo}`); return true; } }
    }
    await page.waitForTimeout(500);
  }
  if (opcional) return false;
  dbg(`não achei "${rotulo}". Botões/links visíveis: ${JSON.stringify(await textos(page))}`);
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
async function escolheEvento(page, ev) {
  const nomeRe = new RegExp(esc(ev.tmEvento).replace(/\s+/g, "\\s+"), "i");
  // o painel pode já abrir a janela "selecionar evento" sozinho (logo após o login); se não, abre por "Meus eventos"
  const dialogo = () => page.locator('#modalSelecionarEvento:visible, [role="dialog"]:visible, .modal.show:visible').first();
  const conteudo = async () => dialogo().evaluate((e) => (e.id ? "#" + e.id + " " : "") + (e.innerText || "").replace(/\s+/g, " ").slice(0, 1500)).catch(() => "");
  let aberto = await dialogo().isVisible().catch(() => false);
  const jaNele = await page.getByText(nomeRe).first().isVisible().catch(() => false);
  if (!aberto) {
    await clicaTexto(page, /meus eventos/i, "Meus eventos", { opcional: jaNele, timeout: 15000 });
    await page.waitForTimeout(1200);
    aberto = await dialogo().isVisible().catch(() => false);
  }
  dbg(aberto ? "janela de seleção de evento aberta" : "sem janela de seleção (procura na página)");
  await page.waitForTimeout(800);
  let escopo = aberto ? dialogo() : page;
  // a lista da janela pode carregar depois de aberta: espera o nome aparecer (até 20 s)
  let achou = await escopo.getByText(nomeRe).first().waitFor({ state: "visible", timeout: 20000 }).then(() => true).catch(() => false);
  if (aberto) dbg(`conteúdo da janela: ${await conteudo()}`);
  if (!achou && aberto) {
    // rola a lista (pode carregar ao rolar)
    await dialogo().evaluate((e) => { e.querySelectorAll("*").forEach((x) => { if (x.scrollHeight > x.clientHeight + 20) x.scrollTop = x.scrollHeight; }); }).catch(() => {});
    await page.waitForTimeout(1500);
    achou = await escopo.getByText(nomeRe).first().isVisible().catch(() => false);
  }
  if (!achou && aberto) {
    // campo de busca da janela (ignora campos só-leitura, como o filtro de período)
    const campos = dialogo().locator('input:not([readonly]):not([disabled]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="date"])');
    const nCampos = await campos.count().catch(() => 0);
    for (let i = 0; i < nCampos && !achou; i++) {
      const c = campos.nth(i);
      if (!(await c.isVisible().catch(() => false))) continue;
      const ok = await c.fill(ev.tmEvento, { timeout: 5000 }).then(() => true).catch(() => false);
      if (!ok) continue;
      await c.press("Enter").catch(() => {});
      dbg(`digitou o nome no campo ${i + 1} da janela`);
      achou = await escopo.getByText(nomeRe).first().waitFor({ state: "visible", timeout: 8000 }).then(() => true).catch(() => false);
    }
  }
  if (!achou) {
    log(`  nome não apareceu na janela.${aberto ? " Conteúdo agora: " + (await conteudo()) : ""}`);
    if (aberto) escopo = page;   // tenta na página toda
  }
  // escolhe o item que tem o nome (e a data, se informada)
  const cands = escopo.getByText(nomeRe);
  const n = await cands.count();
  const opcoes = [];
  for (let i = 0; i < n; i++) {
    const el = cands.nth(i); if (!(await el.isVisible().catch(() => false))) continue;
    // sobe até a "linha" do evento: para antes de um bloco que já contenha outro evento com o mesmo nome
    const bloco = await el.evaluate((e, src) => {
      const re = new RegExp(src, "gi"); let x = e, best = e;
      for (let k = 0; k < 6 && x.parentElement; k++) {
        const p = x.parentElement, t = p.innerText || "";
        if ((t.match(re) || []).length > 1 || t.length > 300) break;
        best = p; x = p;
      }
      return (best.innerText || "").replace(/\s+/g, " ").slice(0, 160);
    }, nomeRe.source);
    opcoes.push({ el, bloco });
  }
  dbg(`eventos encontrados com esse nome: ${JSON.stringify(opcoes.map((o) => o.bloco))}`);
  let alvo = opcoes;
  if (ev.tmData) alvo = opcoes.filter((o) => o.bloco.includes(ev.tmData));
  if (!alvo.length && opcoes.length === 1) { log(`  data "${ev.tmData}" não aparece na lista; só existe um evento com esse nome — usando ele.`); alvo = opcoes; }
  if (!alvo.length && opcoes.length > 1) throw new Error(`Há ${opcoes.length} eventos "${ev.tmEvento}" e nenhum com a data "${ev.tmData}": ${opcoes.map((o) => o.bloco.slice(0, 60)).join(" | ")}`);
  if (!alvo.length) { if (jaNele && !ev.tmData) return; throw new Error(`Evento "${ev.tmEvento}${ev.tmData ? " " + ev.tmData : ""}" não encontrado em Meus eventos`); }
  if (alvo.length > 1 && ev.tmData == null) log(`  atenção: ${alvo.length} eventos com esse nome — usando o primeiro. Informe tmData para escolher a edição.`);
  await alvo[0].el.click();
  await page.waitForTimeout(1200);
  // se a janela continuar aberta, confirma (alguns painéis pedem "Selecionar"/"Acessar")
  if (aberto && (await dialogo().isVisible().catch(() => false))) {
    const ok = dialogo().getByRole("button", { name: /selecionar|confirmar|acessar|entrar|abrir|ok/i }).first();
    if (await ok.isVisible().catch(() => false)) { await ok.click(); dbg("confirmou a seleção do evento"); }
  }
  await dialogo().waitFor({ state: "hidden", timeout: 15000 }).catch(() => dbg("janela de evento ainda visível após escolher"));
  await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(1500);
  dbg(`evento aberto: ${new URL(page.url()).pathname}`);
}
async function exportaAnalitico(page) {
  await clicaTexto(page, /^relat[oó]rios$/i, "Relatórios");
  await page.waitForTimeout(800);
  await clicaTexto(page, /anal[ií]tico de vendas/i, "Analítico de Vendas");
  await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
  await clicaTexto(page, /gerar relat[oó]rio/i, "Gerar Relatório");
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(2500);
  const dl = page.waitForEvent("download", { timeout: 60000 });
  await clicaTexto(page, /^exportar$/i, "Exportar");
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
  const eventos = (config.eventos || []).filter((e) => e && e.fonte === "ticketmaker");
  if (!eventos.length) { log("Nenhum evento Ticket Maker em lab_state.id=3.data.eventos. Nada a fazer."); return; }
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
        await escolheEvento(page, ev);
        const agg = aggregateAnalitico(readXlsx(await exportaAnalitico(page)));
        agg.atualizadoEm = new Date().toISOString();
        mapa[ev.id_event] = agg;
        log(`  -> ${agg.total} vendidos${agg.cortesias ? ` + ${agg.cortesias} cortesias` : ""}, ${Object.keys(agg.porDia).length} dias de venda, ${Object.keys(agg.porTipo).length} tipos de ingresso`);
      } catch (e) {
        log(`  FALHOU: ${e.message} — mantém os dados anteriores.`);
        falhas.push(`${ev.id_event}: ${e.message}`);
        if (ant) mapa[ev.id_event] = { ...ant, ultimoErro: { em: new Date().toISOString(), msg: String(e.message).slice(0, 200) } };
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
module.exports = { readXlsx, aggregateAnalitico, numBR, isoData };
