const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.join(__dirname, "..");
const read = file => fs.readFileSync(path.join(root, file), "utf8");

test("instalação inicia na raiz, sem parâmetros da sessão, e publica ícones com dimensões corretas", () => {
  const manifest = JSON.parse(read("manifest.webmanifest"));
  for (const key of ["id", "scope", "start_url"]) assert.equal(manifest[key], "/");
  assert.equal(manifest.display, "standalone");
  const allowed = new Set(read(".vercelignore").split(/\r?\n/));
  for (const url of ["/manifest.webmanifest", "/js/install.js", "/icons"]) assert.ok(allowed.has("!" + url));
  for (const [purpose, size] of [["any", 192], ["any", 512], ["maskable", 512]]) {
    const icon = manifest.icons.find(i => i.purpose === purpose && i.sizes === size + "x" + size);
    assert.match(icon.src, /^\/icons\/[a-z0-9-]+\.png$/);
    assert.ok(allowed.has("!" + icon.src));
    const file = fs.readFileSync(path.join(root, icon.src));
    assert.equal(file.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(file.readUInt32BE(16), size);
    assert.equal(file.readUInt32BE(20), size);
  }
});

function setup({ installed = false, android = true, origin = "https://financas-yg.vercel.app" } = {}) {
  const events = new Map(), nodes = new Map(), messages = [];
  function node(id) {
    if (!nodes.has(id)) {
      const control = {
        hidden: true, open: false, classList: { toggle(_, hidden) { control.hidden = hidden; } },
        addEventListener(name, handler) { this[name] = handler; },
        showModal() { this.open = true; }, close() { this.open = false; },
      };
      nodes.set(id, control);
    }
    return nodes.get(id);
  }
  const win = {
    isSecureContext: true, matchMedia: () => ({ matches: installed }),
    addEventListener(name, handler) { events.set(name, handler); },
  };
  vm.runInNewContext(read("js/install.js"), {
    window: win, document: { getElementById: node }, navigator: { userAgent: android ? "Android" : "Desktop" },
    location: { origin, hash: "#access_token=synthetic" }, toast: text => messages.push(text),
  });
  return { button: node("install-app"), help: node("install-help"), now: node("install-now"), messages,
    offer(prompt) { events.get("beforeinstallprompt")?.({ preventDefault() {}, prompt, userChoice: Promise.resolve({outcome:"dismissed"}) }); },
    finish() { events.get("appinstalled")?.(); } };
}

test("Android mostra instruções quando necessário, usa o convite uma só vez e não anuncia instalação cancelada", async () => {
  const h = setup();
  assert.equal(h.button.hidden, false);
  await h.button.click();
  assert.equal(h.help.open, true);
  let clicks = 0;
  h.offer(() => { clicks++; });
  assert.equal(clicks, 0);
  assert.equal(h.now.hidden, false);
  await Promise.all([h.now.click(), h.button.click()]);
  assert.equal(clicks, 1);
  assert.equal(h.help.open, false);
  assert.equal(h.messages.length, 0);
  await h.button.click();
  assert.equal(h.help.open, true);
  h.finish();
  assert.equal(h.help.open, false);
  assert.equal(h.button.hidden, true);
  assert.equal(h.messages.length, 1);
});

test("navegador sem suporte, domínio de prévia e janela já instalada não solicitam instalação", async () => {
  const pc = setup({ android: false });
  assert.equal(pc.button.hidden, true);
  pc.offer(() => { throw Error("indisponível"); });
  assert.equal(pc.button.hidden, false);
  await pc.button.click();
  assert.equal(pc.button.hidden, true);
  assert.equal(pc.messages.length, 1);
  for (const options of [{ installed: true }, { origin: "https://preview.invalid" }]) {
    const h = setup(options);
    h.offer(() => assert.fail("não deve instalar"));
    assert.equal(h.button.hidden, true);
  }
});
