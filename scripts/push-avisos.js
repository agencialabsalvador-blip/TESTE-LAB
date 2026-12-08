// LAB Intelligence · notificações com o app FECHADO (Web Push)
// Roda no GitHub Actions logo depois do robô do Ticket Maker (a cada 5 min).
// 1) lê o estado do app (lab_state id=1) e as vendas sincronizadas (id=3) com a chave de serviço;
// 2) abre o próprio app publicado num navegador invisível (sem login, rede do Supabase bloqueada —
//    nada é gravado) e calcula os avisos com a MESMA função do sino (avCalc);
// 3) para cada aparelho inscrito (tabela push_subs), envia só os avisos novos de Atenção/Urgente,
//    uma vez por dia cada, das 8h às 22h (horário da Bahia).
const { chromium } = require("playwright");
const webpush = require("web-push");

const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const KEY = process.env.SUPABASE_SERVICE_KEY;
const APP_URL = process.env.APP_URL || "https://labintelligence.netlify.app/";
const VAPID_PUBLIC = process.env.VAPID_PUBLIC, VAPID_PRIVATE = process.env.VAPID_PRIVATE;
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:agencialabsalvador@gmail.com";
const FORCAR_HORA = process.env.PUSH_IGNORA_HORARIO === "1";   // só para teste
const log = (...a) => console.log(...a);

const H = () => ({ apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" });
async function rest(path, opts = {}) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { ...opts, headers: { ...H(), ...(opts.headers || {}) } });
  if (!r.ok) throw new Error(`${path.split("?")[0]}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  const t = await r.text(); return t ? JSON.parse(t) : null;
}
const agoraBahia = () => new Date(Date.now() - 3 * 3600e3);          // UTC-3, sem horário de verão
const hojeBahia = () => agoraBahia().toISOString().slice(0, 10);

async function calculaAvisos(estado, sync) {
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ timezoneId: "America/Bahia", locale: "pt-BR", serviceWorkers: "block" });
    // nunca deixa o app falar com o Supabase daqui (nada de login, leitura ou gravação)
    await ctx.route(/supabase\.co/, (r) => r.abort());
    await ctx.route(/googleapis|gstatic|google\.com|accounts\.google/, (r) => r.abort());
    const page = await ctx.newPage();
    const erros = []; page.on("pageerror", (e) => erros.push(e.message));
    await page.goto(APP_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForFunction(() => typeof avCalc === "function" && typeof _applyState === "function", null, { timeout: 30000 });
    const r = await page.evaluate(({ estado, sync }) => {
      const ok = _applyState(estado);
      try { if (sync && typeof SYNC_DATA !== "undefined") SYNC_DATA = sync; } catch (_) {}
      try { if (typeof _scnSyncAllPagantes === "function") _scnSyncAllPagantes(); } catch (_) {}
      const l = avCalc();
      return { ok, ver: typeof APP_VER !== "undefined" ? APP_VER : "?", eventos: (EVENTS || []).length,
        avisos: l.map((a) => ({ c: a.c, lv: a.lv, id: a.id, t: a.t, d: a.d, go: a.go })) };
    }, { estado, sync });
    if (erros.length) log(`  avisos do app no navegador: ${erros.slice(0, 2).join(" | ").slice(0, 200)}`);
    return r;
  } finally { await browser.close(); }
}

async function main() {
  if (!SUPABASE_URL || !KEY) throw new Error("SUPABASE_URL/SUPABASE_SERVICE_KEY ausentes");
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) { log("Notificações: chaves VAPID não configuradas — nada a enviar."); return; }
  const h = agoraBahia().getUTCHours();
  if (!FORCAR_HORA && (h < 8 || h >= 22)) { log(`Notificações: ${h}h na Bahia — silêncio (8h às 22h).`); return; }

  const subs = (await rest("push_subs?select=endpoint,sub,email,cats,ativo,enviados,erros&ativo=eq.true")) || [];
  if (!subs.length) { log("Notificações: nenhum aparelho inscrito."); return; }

  const [s1] = (await rest("lab_state?id=eq.1&select=data")) || [];
  const [s3] = (await rest("lab_state?id=eq.3&select=data")) || [];
  if (!s1 || !s1.data) throw new Error("estado do app (id=1) vazio");
  const R = await calculaAvisos(s1.data, s3 && s3.data);
  // só Atenção/Urgente; avisos que dependem do aparelho (salvamento local) ficam de fora
  const avisos = R.avisos.filter((a) => a.lv >= 2 && !/^s-(lock|push)/.test(a.id));
  log(`Notificações: app ${R.ver}, ${R.eventos} eventos, ${R.avisos.length} avisos (${avisos.length} de atenção/urgentes), ${subs.length} aparelho(s).`);

  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
  const hoje = hojeBahia();
  for (const s of subs) {
    const quem = `aparelho …${String(s.endpoint).slice(-6)}`;   // log público: sem e-mail
    const cats = Array.isArray(s.cats) && s.cats.length ? s.cats : null;
    const enviados = {}; Object.entries(s.enviados || {}).forEach(([k, v]) => { if (v === hoje) enviados[k] = v; });
    const novos = avisos.filter((a) => (!cats || cats.includes(a.c)) && enviados[a.id] !== hoje);
    if (!novos.length) { if (Object.keys(enviados).length !== Object.keys(s.enviados || {}).length) await salva(s.endpoint, { enviados }); continue; }
    const msgs = novos.length <= 3
      ? novos.map((a) => ({ title: a.t, body: a.d, tag: a.id, go: a.go || "", lv: a.lv }))
      : [{ title: `${novos.length} avisos no LAB Intelligence`, body: novos.slice(0, 3).map((a) => a.t).join("\n"), tag: "lab-resumo-" + hoje, go: "", lv: Math.max(...novos.map((a) => a.lv)) }];
    let ok = 0, falhou = null;
    for (const m of msgs) {
      try {
        await webpush.sendNotification(s.sub, JSON.stringify({ title: m.title, body: m.body, tag: m.tag, go: m.go }),
          { TTL: 6 * 3600, urgency: m.lv >= 3 ? "high" : "normal" });
        ok++;
      } catch (e) { falhou = e; break; }
    }
    if (falhou) {
      const st = falhou.statusCode;
      if (st === 404 || st === 410) { await salva(s.endpoint, { ativo: false }); log(`  ${quem}: inscrição expirou (${st}) — desativada; o app refaz ao abrir.`); }
      else { await salva(s.endpoint, { erros: (s.erros || 0) + 1 }); log(`  ${quem}: falha ao enviar (${st || falhou.message}).`); }
      continue;
    }
    novos.forEach((a) => { enviados[a.id] = hoje; });
    await salva(s.endpoint, { enviados, erros: 0 });
    const porCat = {}; novos.forEach((a) => { porCat[a.c] = (porCat[a.c] || 0) + 1; });
    log(`  ${quem}: ${ok} notificação(ões) enviada(s) · ${Object.entries(porCat).map(([c, n]) => c + " " + n).join(", ")}`);   // sem textos: o log do GitHub é público
  }
}
async function salva(endpoint, campos) {
  await rest(`push_subs?endpoint=eq.${encodeURIComponent(endpoint)}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(campos) });
}

main().catch((e) => { console.error("Notificações: FALHOU —", e.message); process.exit(1); });
