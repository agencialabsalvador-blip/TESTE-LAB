async function getConfig() {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/lab_state?id=eq.${CONFIG_ROW_ID}&select=data`,
    { headers: sbHeaders }
  );
  if (!res.ok) {
    throw new Error(`Falha ao ler config (HTTP ${res.status}) — abortando sem salvar nada.`);
  }
  const rows = await res.json();
  if (!Array.isArray(rows)) {
    throw new Error("Resposta inesperada ao ler config — abortando sem salvar nada.");
  }
  if (rows.length > 0) return rows[0].data;
  return { token: BD_SEED_TOKEN || null, eventos: [], resultados: {} };
}
