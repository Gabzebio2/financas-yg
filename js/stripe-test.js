"use strict";

const StripeTest = (() => {
  const el = name => document.getElementById("stripe-test-" + name);
  const row = el("row"), button = el("button"), status = el("status");
  const setup = el("setup"), target = el("target");
  if (!row || !button || !status || !setup || !target) return { render() {} };
  const label = button.textContent;
  let view = null, pending = null;

  function currentFolder() {
    return { id: Dashboard.getImportTargetId(), name: Dashboard.currentDatasetName(), profile: Dashboard.currentProfile() };
  }
  function identity(ds) {
    if (document.getElementById("screen-dash")?.classList.contains("hidden") ||
        ds?.profile !== "pj" || typeof ds.name !== "string" || ds.name.trim().toUpperCase() !== "ELEVEN" ||
        typeof ds.id !== "string" || !/^[a-z0-9]{6,40}$/.test(ds.id)) return null;
    const owner = Cloud.getFolderOwner();
    if (!owner || !Cloud.ownsFolder(ds.id) || Dashboard.getImportTargetId() !== ds.id) return null;
    const userId = owner.slice(owner.lastIndexOf("|") + 1);
    return { owner, id: ds.id, target: userId + "/" + ds.id };
  }
  function message(text, showSetup = false) {
    status.textContent = text;
    setup.hidden = !showSetup;
    if (!showSetup) setup.open = false;
    target.value = showSetup ? view.target : "";
  }
  function cancel() {
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.controller.abort();
    pending = null;
    button.textContent = label;
  }
  function render(ds) {
    const next = identity(ds);
    if (next && view?.owner === next.owner && view.id === next.id) return;
    cancel();
    view = next;
    row.hidden = !view;
    message("", !!view);
  }
  function active(job) {
    if (pending !== job) return false;
    render(currentFolder());
    return pending === job;
  }
  async function run() {
    if (pending) {
      cancel();
      message("Teste cancelado.");
      return;
    }
    const previous = view;
    render(currentFolder());
    if (!view || previous !== view) return;
    const token = Cloud.getToken();
    if (!token) { message("Entre novamente na conta para testar."); return; }

    const job = { controller: new AbortController() };
    pending = job;
    button.textContent = "Cancelar teste";
    message("Testando a conexão com a Stripe…");
    job.timer = setTimeout(() => {
      if (!active(job)) return;
      cancel();
      message("O teste demorou demais. Tente novamente.");
    }, 22000);
    try {
      const response = await fetch("/api/stripe-test", {
        method: "GET", headers: { Authorization: "Bearer " + token, "x-folder-id": view.id },
        signal: job.controller.signal, cache: "no-store", redirect: "error",
      });
      const result = await response.json();
      if (!active(job)) return;
      if (response.ok && result?.status === "connected") message("Conexão confirmada no ambiente de teste da Stripe.");
      else if (response.status === 401) message("Entre novamente na conta para testar.");
      else if (response.status === 403) message("Sincronize a pasta Eleven e confira o vínculo no servidor.", true);
      else if (response.status === 503 && result?.status === "setup_required") message("Confira a chave de teste e o identificador da Eleven na Vercel.", true);
      else message("Não foi possível confirmar a conexão. Tente novamente.");
    } catch {
      if (active(job)) message("Não foi possível testar agora. Confira sua conexão e tente novamente.");
    } finally {
      if (pending === job) cancel();
    }
  }
  button.addEventListener("click", run);
  target.addEventListener("click", () => target.select());
  const copy = el("copy");
  copy?.addEventListener("click", async () => {
    const before = view;
    render(currentFolder());
    if (!view || before !== view || setup.hidden || target.value !== view.target) return;
    try {
      await navigator.clipboard.writeText(view.target);
      if (view === before && !pending) status.textContent = "Identificador da Eleven copiado.";
    } catch {
      if (view !== before || pending || setup.hidden) return;
      target.focus();
      target.select();
      status.textContent = "Identificador selecionado. Use a opção Copiar do aparelho.";
    }
  });
  document.addEventListener("fyg:cloudstate", () => render(currentFolder()));
  document.addEventListener("fyg:screen", event => render(event.detail?.id === "screen-dash" ? currentFolder() : null));
  return { render };
})();
