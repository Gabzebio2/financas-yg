/* A instalação abre a raiz do site. Não copia a URL atual, a sessão ou as pastas. */
"use strict";

(() => {
  if (!window.isSecureContext || !["https://financas-yg.vercel.app", "http://127.0.0.1:8766", "http://localhost:8766"].includes(location.origin)) return;
  const standalone = window.matchMedia("(display-mode: standalone)");
  if (standalone.matches) return;
  const android = /Android/i.test(navigator.userAgent);
  const shortcut = document.getElementById("install-app");
  const help = document.getElementById("install-help");
  const installNow = document.getElementById("install-now");
  let offer = null, busy = false, installed = false;

  function refresh() {
    const hide = installed || standalone.matches;
    shortcut.classList.toggle("hidden", hide || (!android && !offer && !busy));
    shortcut.disabled = busy;
    installNow.classList.toggle("hidden", !offer || busy);
    if (hide && help.open) help.close();
  }

  window.addEventListener("beforeinstallprompt", event => {
    if (installed || standalone.matches) return;
    event.preventDefault();
    offer = event;
    refresh();
  });
  window.addEventListener("appinstalled", () => {
    installed = true;
    offer = null;
    refresh();
    toast("Finanças YG instalado. Abra pelo ícone do app.");
  });
  standalone.addEventListener?.("change", refresh);

  async function install() {
    if (busy || installed || standalone.matches) return;
    if (!offer) {
      if (android && !help.open) help.showModal();
      return;
    }
    // Cada convite do navegador só pode ser usado uma vez, por ação do usuário.
    const prompt = offer;
    offer = null;
    busy = true;
    if (help.open) help.close();
    refresh();
    try {
      await prompt.prompt();
      await prompt.userChoice;
    } catch {
      if (!installed && !standalone.matches) {
        if (android) help.showModal();
        else toast("Use a opção de instalação no menu do navegador.");
      }
    } finally {
      busy = false;
      refresh();
    }
  }
  shortcut.addEventListener("click", install);
  installNow.addEventListener("click", install);
  refresh();
})();
