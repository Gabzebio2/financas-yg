/* ===== Finanças YG — núcleo: utilidades, armazenamento, navegação, home ===== */
"use strict";

// Anti-clickjacking: impede que o app rode dentro de iframe de outro site
if (window.top !== window.self) {
  try { window.top.location = window.location.href; }
  catch { window.location.replace("about:blank"); }
}

/* ---------- Utilidades ---------- */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

/* ---------- Moedas ----------
   O app guarda em cada transação a MOEDA em que ela foi lançada e exibe o
   painel numa moeda escolhida (ds.displayCurrency). A conversão só acontece
   quando a moeda exibida é diferente da moeda da transação (ver js/rates.js). */
const CURRENCIES = {
  BRL: { code: "BRL", name: "Real brasileiro", short: "Real", locale: "pt-BR", symbol: "R$", frac: 2 },
  CLP: { code: "CLP", name: "Peso chileno", short: "Peso CL", locale: "es-CL", symbol: "$", frac: 0 },
  PYG: { code: "PYG", name: "Guarani", short: "Guarani", locale: "es-PY", symbol: "₲", frac: 0 },
  USD: { code: "USD", name: "Dólar", short: "Dólar", locale: "en-US", symbol: "US$", frac: 2 },
  EUR: { code: "EUR", name: "Euro", short: "Euro", locale: "de-DE", symbol: "€", frac: 2 },
  GBP: { code: "GBP", name: "Libra esterlina", short: "Libra", locale: "en-GB", symbol: "£", frac: 2 },
  USDT: { code: "USDT", name: "Tether (USDT)", short: "USDT", locale: "en-US", symbol: "USDT", frac: 6, token: true },
  USDC: { code: "USDC", name: "USD Coin (USDC)", short: "USDC", locale: "en-US", symbol: "USDC", frac: 6, token: true },
};
const CURRENCY_CODES = Object.keys(CURRENCIES);
function normCur(code) { return CURRENCY_CODES.includes(code) ? code : "BRL"; }
// DEFAULT é uma preferência de exibição, nunca a moeda de uma transação.
// Pastas legadas sem preferência continuam em BRL; novas pastas optam por DEFAULT.
function normDisplayCur(code, profile) {
  return code === "DEFAULT" || (profile === "pj" && !CURRENCY_CODES.includes(code)) ? "DEFAULT" : normCur(code);
}
function curFrac(code) { return (CURRENCIES[normCur(code)]).frac; }

// Formata um valor numérico na moeda indicada (padrão Real)
function fmtMoney(v, code, includeUnit = true) {
  code = normCur(code);
  const c = CURRENCIES[code];
  try {
    const options = { minimumFractionDigits: c.frac, maximumFractionDigits: c.frac };
    if (!includeUnit) return (Number(v) || 0).toLocaleString(c.locale, options);
    if (c.token) return `${c.symbol} ${(Number(v) || 0).toLocaleString(c.locale, options)}`;
    return (Number(v) || 0).toLocaleString(c.locale, { ...options, style: "currency", currency: code });
  } catch {
    return (includeUnit ? c.symbol + " " : "") + (Number(v) || 0).toFixed(c.frac);
  }
}
const fmtBRL = (v) => fmtMoney(v, "BRL");

const MESES = ["janeiro","fevereiro","março","abril","maio","junho","julho","agosto","setembro","outubro","novembro","dezembro"];
const MESES_ABREV = ["jan","fev","mar","abr","mai","jun","jul","ago","set","out","nov","dez"];

const PALETTE = ["#8b5cf6","#45c483","#f5a524","#f06a5f","#38bdf8","#2dd4bf","#f472b6","#a3e635","#fb923c","#4ade80","#818cf8","#c084fc","#facc15","#94a3b8","#0ea5e9","#e879f9"];

const DEFAULT_CATS = ["Essencial","Lazer","Viagem","Moradia","Saúde","Transporte","Receita","Outros","Mercado"];

// Cartões/contas disponíveis no seletor; novas transações começam sem conta.
const C6_CHECKING = "C6 · Conta/débito";
const CARDS = ["C6",C6_CHECKING,"Nubank Yara","Nubank Gab","Picpay","Wise","Payoneer","Lily","Inter","Ether.fi","Ugly Cash","Ueno","Mercury","Itaú"];

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function stripAccents(s) {
  return String(s || "").normalize("NFD").replace(new RegExp("[\\u0300-\\u036f]", "g"), "").toLowerCase().trim();
}

// Chave para detectar lançamentos repetidos: mesma data + descrição + valor +
// tipo. Usada na importação em lote para avisar sobre possíveis duplicados
// (fatura enviada duas vezes, prints com sobreposição etc.).
function dupTxKey(date, desc, amount, type) {
  return `${date}|${stripAccents(desc)}|${(Number(amount) || 0).toFixed(6)}|${type}`;
}

// Comparação contextual: nenhum resultado é autorização para apagar um gasto.
// A assinatura inclui os dados comparados para invalidar uma revisão após edição.
const ImportMatch = (() => {
  const text = (v) => stripAccents(v).replace(/\s+/g, " ");
  const reference = (v) => String(v || "").trim().toLowerCase();
  function signature(t) {
    return JSON.stringify([t.id || "", t.date, text(t.desc), Number(t.amount), t.type,
      normCur(t.currency), text(t.account), reference(t.referenceId), t.installment || "", t.purchaseDate || ""]);
  }
  function compare(a, b) {
    if (!a || !b || a.type !== b.type || normCur(a.currency) !== normCur(b.currency)) return null;
    // Parcelas da mesma compra podem compartilhar data original, valor e referência.
    if (a.installment && b.installment && a.installment !== b.installment) return null;
    const ref = reference(a.referenceId), sameRef = ref && ref === reference(b.referenceId);
    const sameValue = Number.isFinite(Number(a.amount)) && Number(a.amount) === Number(b.amount);
    const sameDate = isValidISODate(a.date) && a.date === b.date;
    if (!sameRef && !(sameValue && sameDate) && !((a.gen || b.gen) && a.installment && a.installment === b.installment && sameValue)) return null;
    const aa = text(a.account), ba = text(b.account);
    const sameDesc = text(a.desc) && text(a.desc) === text(b.desc);
    // Projeções geradas podem coincidir com a parcela observada em outra fatura.
    const projection = (a.gen || b.gen) && a.installment && a.installment === b.installment && sameDesc && sameValue && aa === ba;
    if (sameRef) {
      const exactReference = !!(sameDate && sameValue && sameDesc && aa && aa === ba &&
        !a.dateEstimated && !b.dateEstimated && a.currency === b.currency &&
        (a.installment || "") === (b.installment || "") &&
        (!a.purchaseDate || !b.purchaseDate || a.purchaseDate === b.purchaseDate));
      return { kind: exactReference ? "strong" : "possible", exactReference, reason: "Mesma referência informada; confira se identifica a mesma operação" };
    }
    if (projection) return { kind: "strong", reason: "Projeção da mesma parcela identificada no lote" };
    if (!sameValue || !sameDate) return null;
    if (aa && ba && aa !== ba) return { kind: "possible", reason: "Data e valor iguais, mas contas diferentes; confira a conta e se são operações distintas" };
    if (a.referenceId && b.referenceId && reference(a.referenceId) !== reference(b.referenceId)) return { kind: "possible", reason: "Data e valor iguais, mas referências diferentes: podem ser operações distintas" };
    if (sameDesc && aa === ba) return { kind: "strong", reason: "Mesma data, descrição, valor, moeda, tipo e conta informada" };
    return { kind: "possible", reason: sameDesc ? "Data, descrição e valor iguais; falta confirmar a conta" : "Só data, valor, moeda e tipo coincidem; a descrição difere" };
  }
  function keys(t) {
    const scope = [t.type, normCur(t.currency)];
    return [JSON.stringify(["value", ...scope, t.date, Number(t.amount)]),
      ...(reference(t.referenceId) ? [JSON.stringify(["ref", ...scope, reference(t.referenceId)])] : []),
      ...(t.installment ? [JSON.stringify(["projection", ...scope, t.installment, Number(t.amount), text(t.desc), text(t.account)])] : [])];
  }
  function addToIndex(index, transaction) {
    keys(transaction).forEach((key) => {
      if (!index.buckets.has(key)) index.buckets.set(key, []);
      index.buckets.get(key).push(transaction);
    });
  }
  function createIndex(transactions = []) {
    const index = { buckets: new Map() };
    transactions.forEach((transaction) => addToIndex(index, transaction));
    return index;
  }
  function find(candidate, transactions) {
    const index = Array.isArray(transactions) ? createIndex(transactions) : transactions || createIndex();
    const candidates = [...new Set(keys(candidate).flatMap((key) => index.buckets.get(key) || []))];
    return candidates.flatMap((transaction) => {
      const match = compare(candidate, transaction);
      return match ? [{ ...match, transaction, signature: signature(transaction) }] : [];
    });
  }
  function reviewKey(candidate, matches) {
    return JSON.stringify([signature(candidate), matches.map((m) => [m.kind, m.signature]).sort()]);
  }
  return { find, compare, signature, reviewKey, createIndex, addToIndex };
})();

// 'YYYY-MM-DD' -> 'dd/mm/aaaa'
function fmtDate(iso) {
  if (!iso) return "—";
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

// Número -> texto de campo já formatado na moeda: 10.25 -> "R$ 10,25"
function fmtMoneyInput(n, code, input) {
  return fmtMoney(Number(n) || 0, code, input?.dataset.unit !== "separate");
}

// Máscara de moeda ao vivo: os dígitos digitados formam as casas decimais da
// moeda. Em Real (2 casas) digitar 1,0,2,5 mostra R$ 0,01 ... R$ 10,25; em
// moedas sem centavos (CLP/PYG) os dígitos formam o inteiro. A moeda vem do
// atributo data-cur do input (padrão Real).
function maskMoneyEl(el, code) {
  code = normCur(code || el.dataset.cur);
  const frac = curFrac(code);
  const digits = el.value.replace(/\D/g, "").slice(0, 15);
  el.value = digits ? fmtMoneyInput(parseInt(digits, 10) / Math.pow(10, frac), code, el) : "";
}

// Valor numérico a partir dos dígitos crus de um texto mascarado (independe do
// separador local — evita a fragilidade do parseMoney em es-CL/es-PY).
function moneyStrValue(str, code) {
  code = normCur(code);
  const digits = String(str || "").replace(/\D/g, "").slice(0, 15);
  if (!digits) return null;
  return parseInt(digits, 10) / Math.pow(10, curFrac(code));
}
function moneyInputValue(el, code) {
  return moneyStrValue(el ? el.value : "", normCur(code || (el && el.dataset.cur)));
}

// Define a moeda de um input mascarado e reformata o que já estiver digitado.
function setMoneyMaskCurrency(el, code) {
  if (!el) return;
  const value = moneyInputValue(el);
  el.dataset.cur = normCur(code);
  // Mudar apenas a unidade não deve transformar R$ 10,00 em CLP 1.000.
  if (value != null) el.value = fmtMoneyInput(value, el.dataset.cur, el);
}

// Liga a máscara num input (idempotente). Retorna o próprio elemento.
function attachMoneyMask(el) {
  if (!el || el.dataset.moneyMask) return el;
  el.dataset.moneyMask = "1";
  el.setAttribute("inputmode", "decimal");
  el.addEventListener("input", () => maskMoneyEl(el));
  return el;
}

// 'YYYY-MM' -> 'set/2025'
function fmtMonth(ym) {
  const [y, m] = ym.split("-");
  return `${MESES_ABREV[Number(m) - 1]}/${y}`;
}

// 'YYYY-MM' -> 'Setembro de 2025'
function fmtMonthLong(ym) {
  const [y, m] = ym.split("-");
  const nome = MESES[Number(m) - 1];
  return `${nome.charAt(0).toUpperCase() + nome.slice(1)} de ${y}`;
}

function daysInMonth(y, m) { // m: 1-12
  return new Date(y, m, 0).getDate();
}

// "1.234,56" / "R$ 65,00" / 65 -> número
function parseMoney(v, code) {
  if (v == null || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const explicitCode = v.match(/\b(?:USDT|USDC|BRL|CLP|PYG|USD|EUR|GBP)\b/i)?.[0].toUpperCase();
  const fractionalToken = curFrac(code || explicitCode) === 6;
  let s = v.trim().replace(/(?:US\$|R\$|CL\$|\b(?:USDT|USDC|BRL|CLP|PYG|USD|EUR|GBP)\b|\$|₲|€|£)/gi, "").replace(/\s/g, "");
  const accountingNegative = /^\(.*\)$/.test(s);
  if (accountingNegative) s = s.slice(1, -1);
  if (!/^[+-]?\d[\d.,]*$/.test(s)) return null;
  let sign = accountingNegative ? -1 : 1;
  if (/^[+-]/.test(s)) {
    if (accountingNegative) return null;
    if (s[0] === "-") sign = -1;
    s = s.slice(1);
  }
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma > -1 && lastDot > -1) {
    const decimal = lastComma > lastDot ? "," : ".";
    const grouping = decimal === "," ? "." : ",";
    const parts = s.split(decimal);
    if (parts.length !== 2 || !/^\d+$/.test(parts[1])) return null;
    const groups = parts[0].split(grouping);
    if (!/^\d{1,3}$/.test(groups[0]) || groups.slice(1).some((g) => !/^\d{3}$/.test(g))) return null;
    s = groups.join("") + "." + parts[1];
  } else if (lastComma > -1 || lastDot > -1) {
    const sep = lastComma > -1 ? "," : ".";
    const parts = s.split(sep);
    if (parts.some((p) => !/^\d+$/.test(p))) return null;
    // As planilhas brasileiras usam ponto para milhares; CSVs em inglês
    // usam vírgula. Uma única vírgula continua sendo decimal em pt-BR.
    const grouped = /^\d{1,3}$/.test(parts[0]) && parts[0] !== "0" && parts.slice(1).every((p) => p.length === 3);
    if (parts.length > 2) {
      if (!grouped) return null;
      s = parts.join("");
    } else s = grouped && sep === "." && !fractionalToken ? parts.join("") : parts.join(".");
  }
  const n = Number(s) * sign;
  return Number.isFinite(n) ? n : null;
}

function isValidISODate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
}

function validDateParts(year, month, day) {
  const value = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return isValidISODate(value) ? value : null;
}

// Data de célula do Excel (serial, Date, 'dd/mm/aaaa', 'aaaa-mm-dd') -> 'YYYY-MM-DD' | null
function parseDateCell(v) {
  if (v == null || v === "") return null;
  if (v instanceof Date && !isNaN(v)) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v < 20000 || v > 80000) return null; // fora da faixa plausível de datas
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/); // dd/mm/aaaa
  if (m) {
    let [, d, mo, y] = m;
    y = Number(y); if (y < 100) y += 2000;
    return validDateParts(y, Number(mo), Number(d));
  }
  m = s.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/); // aaaa-mm-dd / ISO
  if (m) {
    const [, y, mo, d] = m;
    if (s.includes("T") && !Number.isFinite(Date.parse(s))) return null;
    return validDateParts(Number(y), Number(mo), Number(d));
  }
  m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})$/); // dd/mm (sem ano) -> ano atual (comum em faturas/planilhas)
  if (m) {
    const [, d, mo] = m;
    return validDateParts(new Date().getFullYear(), Number(mo), Number(d));
  }
  return null;
}

function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

let toastTimer = null;
function toast(msg) {
  const el = $("#toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), Math.min(8500, Math.max(2600, String(msg).length * 45)));
}

/* ---------- Armazenamento (localStorage) ---------- */
// Guarde a versão efetivamente lida, antes da normalização ou de edições em
// memória. Duas abas podem salvar conteúdos diferentes no mesmo milissegundo.
const storedVersions = new WeakMap();
const Store = {
  loadIndex(includeId) {
    let raw = [];
    try { raw = JSON.parse(localStorage.getItem("fyg:index")); } catch { /* recupera a partir das pastas */ }
    const ids = Array.isArray(raw) ? raw.filter((e) => e && RE_SAFE_ID.test(e.id)).map((e) => e.id) : [];
    // O índice é apenas um catálogo: uma falha antiga ao gravá-lo não deve
    // tornar invisível uma pasta que ainda existe no armazenamento.
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith("fyg:ds:") && RE_SAFE_ID.test(key.slice(7))) ids.push(key.slice(7));
      }
    } catch { /* navegador bloqueou acesso: lista vazia até liberar */ }
    return [...new Set(ids)].filter(id => !includeId || includeId(id)).map((id) => {
      const ds = this.loadDataset(id);
      if (ds) return this._entry(ds);
      // Uma pasta com registro inconsistente continua visível e exportável.
      const raw = this._rawDataset(id);
      if (!raw) return null;
      const now = new Date().toISOString();
      return this._entry({ id, name: typeof raw.name === "string" ? raw.name : "Pasta para recuperar", profile: raw.profile, createdAt: cleanISO(raw.createdAt, now), updatedAt: cleanISO(raw.updatedAt, now), transactions: Array.isArray(raw.transactions) ? raw.transactions : [] });
    }).filter(Boolean);
  },
  saveIndex(idx) {
    if (!Array.isArray(idx)) throw new TypeError("Índice de pastas inválido.");
    this._commit([{ key: "fyg:index", value: JSON.stringify(idx) }]);
  },
  loadDataset(id) {
    try {
      const raw = this._rawDataset(id);
      const ds = normalizeStoredDataset(raw);
      if (ds) storedVersions.set(ds, storedVersions.get(raw));
      return ds;
    }
    catch { return null; }
  },
  datasetChanged(ds) {
    try { return storedVersions.has(ds) && storedVersions.get(ds) !== localStorage.getItem("fyg:ds:" + ds.id); }
    catch { return true; }
  },
  _rawDataset(id) {
    if (typeof id !== "string" || !RE_SAFE_ID.test(id)) return null;
    try {
      const text = localStorage.getItem("fyg:ds:" + id);
      const raw = JSON.parse(text);
      if (!raw || raw.id !== id) return null;
      storedVersions.set(raw, text);
      return raw;
    }
    catch { return null; }
  },
  _entry(ds) {
    return { id: ds.id, name: ds.name, createdAt: ds.createdAt, updatedAt: ds.updatedAt, txCount: ds.transactions.length, profile: ds.profile === "pj" ? "pj" : "pf" };
  },
  // As escritas de um lote são revertidas se o navegador recusar qualquer
  // chave (por exemplo, cota cheia). Só notificamos a nuvem após concluir.
  _commit(changes) {
    const previous = new Map();
    const applied = [];
    try {
      changes.forEach(({ key }) => previous.set(key, localStorage.getItem(key)));
      changes.forEach(({ key, value }) => {
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
        applied.push(key);
      });
    } catch (cause) {
      // Desfaz na ordem inversa: cada passo volta a uma ocupação de espaço
      // já existente, inclusive quando duas pastas trocaram de tamanho.
      applied.reverse().forEach((key) => {
        try {
          if (previous.get(key) == null) localStorage.removeItem(key);
          else localStorage.setItem(key, previous.get(key));
        } catch { /* acesso bloqueado pelo navegador durante a operação */ }
      });
      const message = "Não foi possível salvar. O armazenamento do navegador pode estar cheio ou bloqueado. Exporte um backup e libere espaço antes de tentar novamente.";
      toast(message);
      const error = new Error(message);
      error.name = "StorageError";
      error.cause = cause;
      throw error;
    }
  },
  saveDataset(ds, opts) {
    this.saveDatasets([ds], opts);
  },
  saveDatasets(datasets, opts) {
    if (!Array.isArray(datasets) || !datasets.length) return;
    const seen = new Set();
    const now = new Date().toISOString();
    const saved = datasets.map((ds) => {
      if (!ds || !RE_SAFE_ID.test(ds.id) || !Array.isArray(ds.transactions) || seen.has(ds.id)) throw new TypeError("Pasta inválida ou repetida.");
      seen.add(ds.id);
      return { ...ds, updatedAt: opts?.preserveUpdatedAt ? cleanISO(ds.updatedAt, now) : now };
    });
    const idx = this.loadIndex();
    const previousIds = new Set(idx.map(entry => entry.id));
    saved.forEach((ds) => {
      const position = idx.findIndex((entry) => entry.id === ds.id);
      if (position < 0) idx.unshift(this._entry(ds));
      else idx[position] = this._entry(ds);
    });
    const changes = saved.map((ds) => ({ key: "fyg:ds:" + ds.id, value: JSON.stringify(ds) }));
    changes.push({ key: "fyg:index", value: JSON.stringify(idx) });
    this._commit(changes);
    saved.forEach((ds, i) => {
      datasets[i].updatedAt = ds.updatedAt;
      storedVersions.set(datasets[i], changes[i].value);
    });
    if (opts?.origin !== "remote") {
      const ids = saved.map(ds => ds.id);
      this._notify(ids, ids.filter(id => !previousIds.has(id)));
    }
  },
  deleteDataset(id) {
    if (typeof id !== "string" || !RE_SAFE_ID.test(id)) return;
    const idx = this.loadIndex().filter((x) => x.id !== id);
    // A intenção de excluir vai para a mesma gravação reversível da pasta.
    // Se faltar espaço, mantemos a pasta e a fila como estavam.
    const cloudChanges = typeof Cloud !== "undefined" && Cloud.prepareLocalDelete ? Cloud.prepareLocalDelete(id) : [];
    this._commit([...cloudChanges, { key: "fyg:index", value: JSON.stringify(idx) }, { key: "fyg:ds:" + id, value: null }]);
    if (typeof Cloud !== "undefined" && Cloud.onLocalDelete) Cloud.onLocalDelete(id);
  },
  // Registra as pastas alteradas somente depois da gravação local completa.
  // A nuvem mantém as pendências mesmo sem conexão ou com o envio desativado.
  _notify(ids, createdIds) {
    try { if (typeof Cloud !== "undefined" && Cloud.onLocalChange) Cloud.onLocalChange(ids, createdIds); }
    catch (error) { console.error("Os dados foram salvos localmente, mas a sincronização falhou.", error); }
  },
  createDataset(name) {
    const now = new Date().toISOString();
    const ds = { id: uid(), name: String(name || "").trim().slice(0, 80) || "Sem nome", createdAt: now, updatedAt: now, displayCurrency: "DEFAULT", profile: "pf", categories: [], transactions: [], limits: [], metas: [] };
    DEFAULT_CATS.forEach((c) => ensureCat(ds, c));
    return ds;
  },
};

function folderCategoryName(name, profile = "pf") {
  if (profile !== "pj" && ["salario", "receita"].includes(stripAccents(name))) return "Receita";
  return name;
}

// Atualiza também os vínculos por nome de versões antigas de limites e metas.
function applyPersonalCategories(ds) {
  if (ds.profile === "pj") return ds;
  const receita = ds.categories.find(c => stripAccents(c.name) === "receita");
  const salario = ds.categories.find(c => stripAccents(c.name) === "salario");
  if (receita || salario) {
    const retained = receita || salario;
    ds.categories = ds.categories.filter(c => folderCategoryName(c.name) !== "Receita" || c === retained)
      .map(c => c === retained ? {...c, name:"Receita"} : c);
  }
  ensureCat(ds, "Mercado");
  ensureCat(ds, "Receita");
  const renameList = names => {
    if (!names.some(name => folderCategoryName(name) !== name)) return names;
    let hasReceita = false;
    return names.map(name => folderCategoryName(name)).filter(name => {
      if (name !== "Receita") return true;
      if (hasReceita) return false;
      hasReceita = true;
      return true;
    });
  };
  ds.limits = ds.limits.map(limit => ({
    ...limit, categories:renameList(limit.categories),
    ...(limit.versions && {versions:limit.versions.map(v => ({...v, categories:renameList(v.categories)}))})
  }));
  ds.metas = ds.metas.map(meta => meta.category ? {...meta, category:folderCategoryName(meta.category)} : meta);
  return ds;
}

// Garante que a categoria existe no dataset, com cor fixa
function ensureCat(ds, name) {
  name = folderCategoryName(String(name || "Outros").trim() || "Outros", ds.profile);
  let c = ds.categories.find((x) => stripAccents(x.name) === stripAccents(name));
  if (!c) {
    c = { name, color: PALETTE[ds.categories.length % PALETTE.length] };
    ds.categories.push(c);
  }
  return c;
}

function catColor(ds, name) {
  const c = ds.categories.find((x) => stripAccents(x.name) === stripAccents(name));
  // Só cores #hex são aceitas — impede injeção de atributo via cor vinda de backup
  return c && RE_COLOR.test(c.color) ? c.color : "#64748b";
}

/* ---------- Navegação entre telas ---------- */
const screenTrail = [];
let navigationFolder = null;
function showScreen(id, { returning = false, documents = false } = {}) {
  const previous = document.querySelector(".screen:not(.hidden)")?.id;
  const dataset = typeof Dashboard !== "undefined" ? Dashboard.getImportTargetId?.() : null;
  if (id === "screen-home" || (id === "screen-dash" && dataset !== navigationFolder)) screenTrail.length = 0;
  navigationFolder = dataset;
  if (!returning && previous && id !== "screen-home" && previous !== "screen-import" && (previous !== id || documents)) {
    screenTrail.push({ id: previous, documents, top: window.scrollY, mainTop: $("#main").scrollTop });
    if (screenTrail.length > 24) screenTrail.shift();
  }
  $$(".screen").forEach((s) => s.classList.add("hidden"));
  $("#" + id).classList.remove("hidden");
  $("#btn-back").classList.toggle("hidden", id === "screen-home");
  window.scrollTo?.(0, 0);
  // No celular quem rola é o <main> (evita o botão "voltar ao topo" do navegador)
  const m = $("#main");
  if (m && m.scrollTo) m.scrollTo(0, 0);
  // Ao voltar para o painel, reencaixa os valores do cabeçalho — eles podem
  // ter sido recalculados enquanto o painel estava oculto (tela de Transações).
  if (id === "screen-dash" && typeof Dashboard !== "undefined" && Dashboard.refitHero) {
    requestAnimationFrame(Dashboard.refitHero);
  }
  if (typeof CustomEvent === "function") document.dispatchEvent(new CustomEvent("fyg:screen", { detail: { id, previous } }));
}

function returnToPreviousScreen() {
  const target = screenTrail.pop();
  if (!target || target.id === "screen-home") { goHome(); return; }
  const folderScreen = ["screen-dash", "screen-txs", "screen-analytics"].includes(target.id);
  if (folderScreen && !Cloud.ownsFolder(Dashboard.getImportTargetId())) { goHome(); return; }
  showScreen(target.id, { returning: true });
  requestAnimationFrame(() => {
    window.scrollTo(0, target.top);
    $("#main").scrollTop = target.mainTop;
    if (target.documents) $("#hero-notifications").click();
  });
}

function goHome() {
  showScreen("screen-home");
  renderFolders();
}

/* ---------- Modal de nome (prompt) ---------- */
let nameCallback = null;
function askName(title, initial, cb, opts) {
  opts = opts || {};
  $("#modal-name-title").textContent = title;
  const input = $("#modal-name-input");
  // Flag "money": o listener único (ver DOMContentLoaded) mascara na moeda
  // indicada (data-cur, padrão R$) só quando ligado — o mesmo input serve para
  // renomear pastas (texto normal).
  input.dataset.money = opts.money ? "1" : "";
  input.dataset.cur = opts.money ? normCur(opts.currency) : "";
  input.value = initial || "";
  nameCallback = cb;
  $("#modal-name").classList.remove("hidden");
  setTimeout(() => { input.focus(); input.select(); }, 50);
}
function closeNameModal() {
  $("#modal-name").classList.add("hidden");
  nameCallback = null;
}

/* ---------- Modal de confirmação ---------- */
let confirmCallback = null;
function askConfirm(title, text, cb, options) {
  $("#modal-confirm-title").textContent = title;
  $("#modal-confirm-text").textContent = text;
  $("#modal-confirm-text").style.whiteSpace = "pre-line";
  const button = $("#btn-confirm-ok");
  button.textContent = options?.confirmLabel || "Excluir";
  button.classList.toggle("btn-danger", !options?.confirmLabel);
  button.classList.toggle("btn-primary", !!options?.confirmLabel);
  const choice = $("#modal-confirm-choice");
  choice.classList.toggle("hidden", !options?.checkboxLabel);
  const checkbox = $("#modal-confirm-check");
  checkbox.checked = false;
  $("#modal-confirm-check-label").textContent = options?.checkboxLabel || "";
  confirmCallback = options?.checkboxLabel ? () => cb(checkbox.checked) : cb;
  $("#modal-confirm").classList.remove("hidden");
}
function closeConfirmModal() {
  $("#modal-confirm").classList.add("hidden");
  confirmCallback = null;
}

/* ---------- Home: pastas salvas ---------- */
function accountFolderOwner() {
  return typeof Cloud !== "undefined" ? Cloud.getFolderOwner?.() || null : null;
}
function accountFolderIndex() {
  return accountFolderOwner() ? Store.loadIndex(Cloud.ownsFolder) : [];
}
function showAccountSettings() {
  showScreen("screen-account");
  $("#home-account").open = true;
}
let loginFromFolders = false;
function showFolderLogin() {
  loginFromFolders = true;
  showAccountSettings();
  $("#cloud-email")?.focus();
}
function renderFolders() {
  const owner = accountFolderOwner();
  const idx = accountFolderIndex();
  const grid = $("#folders-grid");
  const rail = $("#folder-rail");
  if (rail) {
    rail.hidden = !idx.length;
    rail.innerHTML = idx.length ? '<span>Abrir pasta</span>' + idx.map(e => `<button type="button" data-folder-id="${escapeHtml(e.id)}">${escapeHtml(e.name)}</button>`).join("") : "";
  }
  const count = $("#folder-count");
  if (count) count.textContent = owner ? `${idx.length} ${idx.length === 1 ? "pasta da conta" : "pastas da conta"}` : "";
  for (const selector of ["#card-new","#card-business","#card-upload","#btn-import-backup","#btn-copy-backup","#btn-export-backup"]) {
    const button = $(selector);
    if (button) button.disabled = !owner;
  }
  if (!owner) {
    grid.innerHTML = '<div class="empty-folders"><strong>Entre para ver suas pastas</strong><span>Use a mesma conta no computador e no celular.</span><button type="button" class="btn btn-primary btn-sm" data-folder-login>Entrar na conta</button></div>';
    return;
  }
  if (!idx.length) {
    grid.innerHTML = '<div class="empty-folders"><strong>Nenhuma pasta da conta para mostrar</strong><span>As pastas aparecem após a sincronização. Você também pode criar uma pasta nesta conta.</span></div>';
    return;
  }
  grid.innerHTML = idx.map((e) => `
    <div class="folder-card" data-profile="${e.profile === "pj" ? "company" : "personal"}" data-id="${escapeHtml(e.id)}">
      <div class="folder-info">
        <div class="folder-kind"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10H3z" stroke-linejoin="round"/><path d="M3 10h18"/></svg>${e.profile === "pj" ? "Empresa" : "Pessoa física"}</div>
        <div class="folder-name" data-name>${escapeHtml(e.name)}</div>
        <div class="folder-meta"><span>Moeda padrão · ${e.profile === "pj" ? "USD" : "PYG"}</span><span>${e.txCount} transaç${e.txCount === 1 ? "ão" : "ões"} · atualizada em ${new Date(e.updatedAt).toLocaleDateString("pt-BR")}</span></div>
      </div>
      <div class="folder-actions">
        <button class="btn-icon" data-action="rename" title="Renomear"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="m15 5 4 4M4 20l4-1L20 7l-4-4L4 15z" stroke-linejoin="round"/></svg></button>
        <button class="btn-icon" data-action="delete" title="Excluir"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
      </div>
    </div>`).join("");
}

function startRenameFolder(cardEl, id) {
  const entry = accountFolderIndex().find((x) => x.id === id);
  if (!entry) return;
  const nameEl = cardEl.querySelector("[data-name]");
  const input = document.createElement("input");
  input.className = "folder-name-input";
  input.value = entry.name;
  nameEl.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (save) => {
    if (done) return; done = true;
    const newName = input.value.trim();
    if (save && newName && newName !== entry.name && Cloud.ownsFolder(id)) {
      const ds = Store.loadDataset(id);
      if (ds) { ds.name = newName; Store.saveDataset(ds); }
      else {
        const all = Store.loadIndex();
        const original = all.find(e => e.id === id);
        if (original) { original.name = newName; Store.saveIndex(all); }
      }
      toast("Pasta renomeada ✔");
    }
    renderFolders();
  };
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") finish(true);
    if (ev.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

/* ---------- Sanitização de dados importados ----------
   Um backup vem de fora do app: NUNCA confiar no conteúdo. Cada campo é
   validado/coagido ao tipo esperado e todos os IDs são regenerados. */
const RE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RE_MONTH = /^(?:\d{4}-(?:0[1-9]|1[0-2])|0000-00)$/;
const RE_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const RE_PARC = /^\d{1,3}\/\d{1,3}$/;

function cleanStr(v, max) {
  return typeof v === "string" ? v.slice(0, max) : "";
}
function cleanNum(v) {
  if (v == null || typeof v === "boolean" || (typeof v !== "number" && typeof v !== "string") || (typeof v === "string" && !v.trim())) return null;
  const n = Number(v);
  return Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? Math.abs(n) : null;
}
function cleanCats(v, fallback, preserveContent) {
  const list = Array.isArray(v) ? [...new Set(v.map((c) => cleanStr(c, preserveContent ? undefined : 40).trim()).filter(Boolean))] : [];
  return list.length ? list : (fallback || []);
}

// IDs próprios do app são base36 (a-z0-9). Ao restaurar do Drive (dados do
// próprio usuário) preservamos IDs válidos p/ não duplicar no round-trip;
// em backups importados de terceiros, sempre regeramos.
const RE_SAFE_ID = /^[a-z0-9]{6,40}$/;
const RE_RECEIPT_ID = /^receipt_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}_(?:\d{1,5}|[a-f0-9]{32})$/i;
function keepOrNewId(v, preserve) {
  return preserve && typeof v === "string" && RE_SAFE_ID.test(v) ? v : uid();
}
function cleanISO(v, fallback) {
  return typeof v === "string" && isValidISODate(v.slice(0, 10)) && v[10] === "T" && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : fallback;
}

// The marker records an estimate, never proof of a date read from a document.
// Keep only coherent anchors; malformed metadata cannot produce a UI claim.
function isPendingBill(t) {
  return t.type === "despesa" && t.paymentStatus === "pending";
}
function accountingDate(t) {
  // Uma parcela adiantada também pode ser reaberta e quitada em outro dia.
  if (t.paymentStatus === "paid" && t.type === "despesa" && isValidISODate(t.paidOn)) return t.paidOn;
  if (isPendingBill(t) || t.advance) return t.date;
  if (t.type === "despesa" && isValidISODate(t.paidOn)) return t.paidOn;
  return t.billClosingDate ? InstallmentSchedule.statementDate(t) : t.date;
}

const BILL_MONTH_NAMES = new Map();
[MESES, MESES_ABREV, ["enero","febrero","marzo","abril","mayo","junio","julio","agosto","septiembre","octubre","noviembre","diciembre"],
  ["ene","feb","mar","abr","may","jun","jul","ago","sep","oct","nov","dic"]].forEach(list => {
  list.forEach((name, i) => BILL_MONTH_NAMES.set(stripAccents(name), i + 1));
});
BILL_MONTH_NAMES.set("setiembre", 9);
BILL_MONTH_NAMES.set("sept", 9);

function shiftBillMonth(month, offset) {
  const [year, number] = month.split("-").map(Number);
  const index = year * 12 + number - 1 + offset;
  if (index < 12 || index >= 120000) return "";
  return String(Math.floor(index / 12)).padStart(4, "0") + "-" + String(index % 12 + 1).padStart(2, "0");
}
function printedBillMonth(sources, dueMonth) {
  for (const source of sources) {
    if (!source) continue;
    const text = stripAccents(source);
    // "Vencimento", datas de pagamento e identificadores de referência bancária não indicam consumo.
    const labels = /\b(?:mes de referencia|referencia|ref|competencia|periodo(?: de (?:consumo|faturamento|facturacion))?|referente|fatura de|factura de)\b\s*(?:[:.\-]\s*)?(?:(?:ao?|al|do|de|del)\s+)?(?:mes\s+(?:de\s+)?)?/g;
    for (const label of text.matchAll(labels)) {
      const tail = text.slice(label.index + label[0].length);
      const interval = /^(\d{1,2}\/\d{1,2}\/\d{4})\s*(?:a(?:te|l)?|[-–—])\s*(\d{1,2}\/\d{1,2}\/\d{4})\b/.exec(tail);
      if (interval) {
        const start = parseDateCell(interval[1]), end = parseDateCell(interval[2]);
        if (start && end && start <= end && start.slice(0,7) === end.slice(0,7)) return start.slice(0,7);
        continue;
      }
      const iso = /^(\d{4})[/-](\d{2})\b(?![-/]\d)/.exec(tail);
      const numeric = /^(\d{1,2})[/-](\d{4})\b(?![-/]\d)/.exec(tail);
      const named = /^([a-z]+)\b\.?(?:(?:\s+(?:de\s+)?|\s*[/\-]\s*)(\d{4})\b)?/.exec(tail);
      const number = iso ? Number(iso[2]) : numeric ? Number(numeric[1]) : BILL_MONTH_NAMES.get(named?.[1]);
      if (!number || number > 12) continue;
      const rest = tail.slice((iso || numeric || named)[0].length);
      const rangeEnd = /^\s+(?:a|al|ate|hasta|[-–—])\s+(\d{1,4}|[a-z]+)\b/.exec(rest);
      if (rangeEnd && (/^\d/.test(rangeEnd[1]) || BILL_MONTH_NAMES.has(rangeEnd[1]))) continue;
      const year = iso?.[1] || numeric?.[2] || named?.[2] ||
        String(Number(dueMonth.slice(0,4)) - (number > Number(dueMonth.slice(5,7)) ? 1 : 0)).padStart(4,"0");
      const month = year + "-" + String(number).padStart(2,"0");
      if (isValidISODate(month + "-01")) return month;
    }
  }
  return "";
}
function validBillMonth(value) {
  return typeof value === "string" && isValidISODate(value + "-01");
}
function validBillOrigin(origin) {
  return origin && validBillMonth(origin.dueMonth) && validBillMonth(origin.printedMonth);
}
function projectBillMonth(month, from, to) {
  const diff = 12 * (Number(to.slice(0,4)) - Number(from.slice(0,4))) + Number(to.slice(5,7)) - Number(from.slice(5,7));
  return shiftBillMonth(month,diff);
}
function billPrintedOrigin(t, dueMonth, inherited) {
  const documentMonth = printedBillMonth([t.sourceEvidence], dueMonth);
  if (documentMonth) return {dueMonth, printedMonth:documentMonth};
  const origin = validBillOrigin(t.billReferenceOrigin) ? t.billReferenceOrigin : inherited;
  if (validBillOrigin(origin)) {
    const label = printedBillMonth([t.desc], origin.dueMonth);
    if (!label || label === origin.printedMonth) return origin;
  }
  const printedMonth = printedBillMonth([t.desc], dueMonth);
  return printedMonth ? {dueMonth, printedMonth} : null;
}
function legacyBillReferenceOrigins(transactions) {
  const groups = new Map(), origins = new Map();
  for (const t of transactions) {
    if (!t.fixed || !t.groupId) continue;
    if (!groups.has(t.groupId)) groups.set(t.groupId,[]);
    groups.get(t.groupId).push(t);
  }
  const due = t => t.advance?.scheduledDate || t.date;
  for (const rows of groups.values()) {
    if (rows.length < 2 || !rows.some(t => t.paymentStatus) || rows.some(t => t.type !== "despesa" || !isValidISODate(due(t)))) continue;
    rows.sort((a,b) => due(a).localeCompare(due(b)));
    const first = rows[0], from = due(first).slice(0,7);
    const printed = printedBillMonth([first.desc],from);
    if (!printed || (printed !== from && printed !== shiftBillMonth(from,-1))) continue;
    const desc = stripAccents(first.desc);
    const credible = rows.every((t,i) => {
      const month = due(t).slice(0,7), projected = shiftBillMonth(printed,i);
      if (month !== shiftBillMonth(from,i) || stripAccents(t.desc) !== desc || t.account !== first.account || t.currency !== first.currency) return false;
      const observed = printedBillMonth([t.sourceEvidence],month);
      return (!observed || observed === projected) &&
        (!validBillOrigin(t.billReferenceOrigin) || projectBillMonth(t.billReferenceOrigin.printedMonth,t.billReferenceOrigin.dueMonth,month) === projected);
    });
    if (credible) {
      const origin = {dueMonth:from, printedMonth:printed};
      for (const t of rows) if (!t.billReferenceOrigin) origins.set(t.id, origin);
    }
  }
  return origins;
}
function billReferenceMonth(t, inherited) {
  if (t.type !== "despesa" || !["pending","paid"].includes(t.paymentStatus) || t.invoice ||
      (typeof InstallmentSchedule !== "undefined" && InstallmentSchedule.isC6InvoicePayable(t))) return "";
  const due = t.advance?.scheduledDate || t.date;
  if (!isValidISODate(due)) return "";
  if (validBillMonth(t.billReferenceMonth)) return t.billReferenceMonth;
  const dueMonth = due.slice(0,7);
  const origin = billPrintedOrigin(t, dueMonth, inherited);
  if (origin) return projectBillMonth(origin.printedMonth,origin.dueMonth,dueMonth);
  const desc = stripAccents(t.desc);
  const personal = /\bpersonal\b/.test(desc) &&
    (/^(?:telecom\s+)?personal(?:\s+(?:py|paraguay))?$/.test(desc) ||
      /\b(?:telefonia|internet|telecom|fibra|factura|fatura|pospago|pos[ -]pago)\b/.test(desc)) &&
    !/\b(?:recarga|prepago|pre[ -]pago|prestamo|emprestimo|credito personal|personal trainer)\b/.test(desc);
  return personal ? shiftBillMonth(dueMonth,-1) || dueMonth : dueMonth;
}
function expenseReportDate(t, inherited) {
  const actual = accountingDate(t);
  const reference = t.paymentStatus === "paid" && billReferenceMonth(t,inherited);
  if (!reference || actual.slice(0,7) === reference) return actual;
  const due = t.advance?.scheduledDate || t.date;
  const [year, month] = reference.split("-").map(Number);
  const day = Math.min(Number(due.slice(8)), daysInMonth(year, month));
  return reference + "-" + String(day).padStart(2,"0");
}
function nextBillReferenceField(anchor, nextDueDate, inherited) {
  const due = anchor.advance?.scheduledDate || anchor.date;
  if (!isValidISODate(due) || !isValidISODate(nextDueDate)) return {};
  if (!["paid","pending"].includes(anchor.paymentStatus) || anchor.type !== "despesa") return {};
  const from = due.slice(0,7);
  const origin = billPrintedOrigin(anchor,from,inherited);
  const result = origin ? {billReferenceOrigin:{dueMonth:origin.dueMonth,printedMonth:origin.printedMonth}} : {};
  if (validBillMonth(anchor.billReferenceMonth)) {
    const month = projectBillMonth(anchor.billReferenceMonth, from, nextDueDate.slice(0,7));
    if (month) result.billReferenceMonth = month;
  }
  return result;
}
function cleanPurchaseSchedule(t) {
  if (!isValidISODate(t.purchaseDate) || !RE_PARC.test(t.installment || "")) return {};
  const key = t.seriesKey;
  return {purchaseDate:t.purchaseDate, ...(typeof key === "string" && key.startsWith("c6:v1:") && key.length <= 2000 ? {seriesKey:key} : {})};
}
function cleanCardCycle(t) {
  const fields = {};
  if (isValidISODate(t.billDueDate)) fields.billDueDate=t.billDueDate;
  if (isValidISODate(t.billClosingDate)) fields.billClosingDate=t.billClosingDate;
  if (fields.billClosingDate || fields.billDueDate) fields.billDateObserved=t.billDateObserved===true;
  if (fields.billDateObserved && Number.isInteger(t.cardBestPurchaseDay) && t.cardBestPurchaseDay>=1 && t.cardBestPurchaseDay<=31) fields.cardBestPurchaseDay=t.cardBestPurchaseDay;
  if (t.creditKind==="card_payment" && t.type==="receita") fields.creditKind=t.creditKind;
  if (["card","transfer","card_payment"].includes(t.c6Section)) fields.c6Section=t.c6Section;
  return fields;
}
function cleanBillFields(t) {
  const result = {};
  if (t.type !== "despesa") return result;
  if (["pending", "paid"].includes(t.paymentStatus)) result.paymentStatus = t.paymentStatus;
  // As despesas antigas só fixadas já tinham sido contabilizadas.
  else if (t.billPinned === true) result.paymentStatus = "paid";
  if (result.paymentStatus && validBillMonth(t.billReferenceMonth)) {
    result.billReferenceMonth = t.billReferenceMonth;
  }
  if (result.paymentStatus && validBillOrigin(t.billReferenceOrigin)) {
    const {dueMonth, printedMonth} = t.billReferenceOrigin;
    result.billReferenceOrigin = {dueMonth,printedMonth};
  }
  if (typeof t.repeatBillReferenceMonth === "string" && isValidISODate(t.repeatBillReferenceMonth + "-01") &&
      t.fixed === true && t.groupId && Number.isInteger(t.repeatMonthlyDay) && t.repeatMonthlyDay >= 1 && t.repeatMonthlyDay <= 31 &&
      /^[a-z0-9]{6,24}$/.test(t.repeatKey || "") && isValidISODate(t.repeatThrough + "-01")) {
    result.repeatBillReferenceMonth = t.repeatBillReferenceMonth;
  }
  if (!isPendingBill(t) && isValidISODate(t.paidOn)) result.paidOn = t.paidOn;
  return result;
}
function validC6InvoicePayments(payments) {
  const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
  return record(payments) && Object.entries(payments).every(([month, payment]) => {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !record(payment) ||
        !isValidISODate(payment.paidOn) || !record(payment.totals)) return false;
    const amounts = Object.entries(payment.totals);
    return amounts.length > 0 && amounts.every(([currency, amount]) =>
      CURRENCY_CODES.includes(currency) && Number.isFinite(amount) && Math.abs(amount) <= Number.MAX_SAFE_INTEGER);
  });
}
function cleanCashback(t) {
  const c=t?.cashback;
  return c && Number.isFinite(c.amount) && c.amount>0 && c.amount<=Number.MAX_SAFE_INTEGER && typeof c.currency==='string' && /^[A-Z]{2,10}$/.test(c.currency)
    ? {cashback:{amount:c.amount,currency:c.currency}} : {};
}
function unsupportedFinancialValue(raw) {
  // Nas versões anteriores, a sentinela DEFAULT persistida num valor era BRL.
  const currency = code => code != null && code !== "DEFAULT" && !CURRENCY_CODES.includes(code);
  for (const [i, t] of (Array.isArray(raw?.transactions) ? raw.transactions : []).entries()) {
    if (!t) continue;
    if (currency(t.currency)) return `lançamento ${i+1} com moeda incompatível (${String(t.currency).slice(0,16)})`;
    if (t.type != null && !["receita","despesa"].includes(t.type)) return `lançamento ${i+1} com tipo incompatível (${String(t.type).slice(0,20)})`;
  }
  for (const [name, list] of [["meta",raw?.metas],["limite",raw?.limits]]) {
    if (!Array.isArray(list)) continue;
    const index = list.findIndex(item => currency(item?.currency));
    if (index >= 0) return `${name} ${index+1} com moeda incompatível`;
  }
  return currency(raw?.weekly?.currency) ? "receitas semanais com moeda incompatível" : "";
}
function cleanAdvance(t) {
  const a=t?.advance;
  return a && isValidISODate(a.scheduledDate) && isValidISODate(a.paidDate) && a.paidDate===t.date && a.paidDate<a.scheduledDate && typeof t.installment==="string" && RE_PARC.test(t.installment)
    ? {advance:{scheduledDate:a.scheduledDate,paidDate:a.paidDate}} : {};
}
function cleanDateEstimate(transaction) {
  if (transaction?.dateEstimated !== true || !isValidISODate(transaction.date)) return {};
  const value = transaction.dateEstimate;
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !["method", "previousDate", "nextDate"].includes(key))) return {};
  const previous = value.previousDate, next = value.nextDate;
  if ((previous !== undefined && !isValidISODate(previous)) || (next !== undefined && !isValidISODate(next))) return {};
  if (value.method === "between") {
    if (!previous || !next || transaction.date < (previous < next ? previous : next) || transaction.date > (previous > next ? previous : next)) return {};
  } else if (value.method === "nearest") {
    if (!!previous === !!next || transaction.date !== (previous || next)) return {};
  } else return {};
  return { dateEstimated: true, dateEstimate: { method: value.method,
    ...(previous ? { previousDate: previous } : {}), ...(next ? { nextDate: next } : {}) } };
}

// Dados locais já pertencem ao usuário. Uma simples leitura não pode
// descartar lançamentos antigos, alterar sinais nem regenerar vínculos.
// Só preenche campos adicionados em versões novas e protege a renderização.
function normalizeStoredDataset(raw) {
  if (!raw || !Array.isArray(raw.transactions)) return null;
  if (unsupportedFinancialValue(raw)) return null;
  if (raw.c6InvoicePayments !== undefined && !validC6InvoicePayments(raw.c6InvoicePayments)) return null;
  if (raw.whatsappRevision != null && (!Number.isSafeInteger(raw.whatsappRevision) || raw.whatsappRevision < 0)) return null;
  if ([raw.categories, raw.metas, raw.limits].some((value) => value != null && !Array.isArray(value))) return null;
  const validRecord = (value) => value && typeof value === "object" && !Array.isArray(value);
  const finiteValue = (value) => (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) && Number.isFinite(Number(value));
  if (raw.transactions.some((t) => !validRecord(t) || !isValidISODate(t.date) || !finiteValue(t.amount))) return null;
  const now = new Date().toISOString();
  const ds = {
    ...raw,
    name: typeof raw.name === "string" ? raw.name : "Sem nome",
    createdAt: cleanISO(raw.createdAt, now),
    updatedAt: cleanISO(raw.updatedAt, now),
    displayCurrency: normDisplayCur(raw.displayCurrency, raw.profile),
    profile: raw.profile === "pj" ? "pj" : "pf",
    categories: [],
    transactions: raw.transactions.map((t) => {
      const { dateEstimated, dateEstimate, advance, cashback, billPinned, paymentStatus, paidOn, billReferenceMonth, billReferenceOrigin, repeatBillReferenceMonth, purchaseDate, seriesKey, billDueDate, billDateObserved, billClosingDate, cardBestPurchaseDay, creditKind, c6Section, ...fields } = t;
      return {
        ...fields,
        id: typeof t.id === "string" && t.id ? t.id : uid(),
        date: t.date,
        amount: Number(t.amount),
        desc: String(t.desc ?? ""),
        category: folderCategoryName(String(t.category || "Outros"), raw.profile),
        account: String(t.account || ""),
        currency: normCur(t.currency),
        type: t.type === "receita" ? "receita" : "despesa",
        ...cleanDateEstimate(t), ...cleanAdvance(t), ...cleanCashback(t), ...cleanBillFields(t), ...cleanPurchaseSchedule(t), ...cleanCardCycle(t),
      };
    }),
    limits: Array.isArray(raw.limits) ? raw.limits : [],
    metas: Array.isArray(raw.metas) ? raw.metas : [],
  };
  if (ds.limits.some((L) => !validRecord(L) || !finiteValue(L.amount) || !Array.isArray(L.categories) || L.categories.some((c) => typeof c !== "string") || (L.versions != null && (!Array.isArray(L.versions) || L.versions.some((v) => !validRecord(v) || typeof v.from !== "string" || !finiteValue(v.amount) || !Array.isArray(v.categories)))))) return null;
  if (ds.metas.some((m) => !validRecord(m) || (!m.category && (!finiteValue(m.target) || (m.saved != null && !finiteValue(m.saved)))))) return null;
  ds.limits.forEach((L) => {
    L.amount = Number(L.amount);
    if (Array.isArray(L.versions)) L.versions.forEach((v) => { v.amount = Number(v.amount); });
  });
  ds.metas.forEach((m) => { if (!m.category) { m.target = Number(m.target); m.saved = Number(m.saved ?? 0); } });
  if (Array.isArray(raw.categories)) raw.categories.forEach((c) => {
    if (!validRecord(c) || typeof c.name !== "string" || !c.name.trim()) return;
    ds.categories.push({ ...c, color: RE_COLOR.test(c.color) ? c.color : PALETTE[ds.categories.length % PALETTE.length] });
  });
  applyPersonalCategories(ds);
  ds.transactions.forEach((t) => ensureCat(ds, t.category));
  return ds;
}

function sanitizeDataset(raw, opts) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.transactions) || raw.transactions.length > 100000) return null;
  if (unsupportedFinancialValue(raw)) return null;
  if (raw.c6InvoicePayments !== undefined && !validC6InvoicePayments(raw.c6InvoicePayments)) return null;
  if (raw.whatsappRevision != null && (!Number.isSafeInteger(raw.whatsappRevision) || raw.whatsappRevision < 0)) return null;
  if (opts?.rejectInvalidTransactions && [raw.categories, raw.metas, raw.limits].some((value) => value != null && !Array.isArray(value))) return null;
  const preserve = !!(opts && opts.preserveIds);
  const preserveContent = !!opts?.preserveContent;
  const text = (value, max) => cleanStr(value, preserveContent ? undefined : max);
  const now = new Date().toISOString();
  const ds = {
    id: keepOrNewId(raw.id, preserve),
    ...(raw.c6InvoicePayments && {c6InvoicePayments:Object.fromEntries(Object.entries(raw.c6InvoicePayments)
      .map(([month, payment]) => [month, {paidOn:payment.paidOn, totals:{...payment.totals}}]))}),
    name: text(raw.name, 80).trim() || "Backup importado",
    createdAt: cleanISO(raw.createdAt, now),
    updatedAt: cleanISO(raw.updatedAt, now),
    ...(Number.isSafeInteger(raw.whatsappRevision) && raw.whatsappRevision >= 0
      ? { whatsappRevision: raw.whatsappRevision } : {}),
    displayCurrency: normDisplayCur(raw.displayCurrency, raw.profile),
    profile: raw.profile === "pj" ? "pj" : "pf",
    categories: [],
    transactions: [],
    limits: [],
    metas: [],
    ...(raw.profile==="pj" && raw.weekly && Array.isArray(raw.weekly.accounts) ? {weekly:{
      accounts:[...new Set(raw.weekly.accounts.filter(a=>typeof a==="string" && a.trim() && a.length<=120))].slice(0,300),
      currency:normCur(raw.weekly.currency),year:Number.isInteger(raw.weekly.year)?raw.weekly.year:null,
      sheetId:/^[a-zA-Z0-9_-]{15,120}$/.test(raw.weekly.sheetId || "")?raw.weekly.sheetId:""
    }}:{}),
  };
  const usedIds = new Set([ds.id]);
  const uniqueId = (value, receipt = false) => {
    let id = preserve && receipt && safeBackupId(value) ? value : keepOrNewId(value, preserve);
    while (usedIds.has(id)) id = uid();
    usedIds.add(id);
    return id;
  };

  // Metas: poupança (target/saved) ou cobrança vinculada a categoria
  if (Array.isArray(raw.metas)) {
    raw.metas.forEach((m) => {
      const name = text(m?.name, 60).trim();
      if (!name) return;
      const category = text(m?.category, 40).trim();
      if (category) {
        ds.metas.push({ id: uniqueId(m?.id), name, category });
      } else {
        const target = cleanNum(m?.target);
        if (target == null || target <= 0) return;
        ds.metas.push({ id: uniqueId(m?.id), name, target, saved: cleanNum(m?.saved) ?? 0, currency: normCur(m?.currency) });
      }
    });
  }

  // Categorias: nome texto puro, cor só #hex
  if (Array.isArray(raw.categories)) {
    raw.categories.forEach((c) => {
      const name = text(c?.name, 40).trim();
      if (!name || ds.categories.some((x) => stripAccents(x.name) === stripAccents(name))) return;
      ds.categories.push({
        name,
        color: RE_COLOR.test(c?.color) ? c.color : PALETTE[ds.categories.length % PALETTE.length],
      });
    });
  }

  // Transações: campos validados, IDs regenerados preservando os grupos
  const groupMap = new Map();
  const mapGroup = (g) => {
    if (typeof g !== "string" || !g) return null;
    if (preserve && safeBackupId(g)) return g;
    if (!groupMap.has(g)) groupMap.set(g, uid());
    return groupMap.get(g);
  };
  raw.transactions.forEach((t) => {
    if (!t || typeof t !== "object") return;
    const date = isValidISODate(t.date) ? t.date : null;
    const validAmount = cleanNum(t.amount);
    // O formato interno já registra o tipo separadamente. Preserve o valor
    // exato, inclusive zero e sinais de registros legados, no round-trip.
    const amount = validAmount == null ? null : Number(t.amount);
    if (!date || amount == null) return;
    ds.transactions.push({
      id: uniqueId(t.id, true),
      groupId: mapGroup(t.groupId),
      fixed: t.fixed === true,
      ...(t.fixed === true && t.groupId && isValidISODate(t.repeatMonth + "-01") && {repeatMonth:t.repeatMonth}),
      ...(t.fixed === true && t.groupId && Number.isInteger(t.repeatMonthlyDay) && t.repeatMonthlyDay >= 1 && t.repeatMonthlyDay <= 31 &&
        /^[a-z0-9]{6,24}$/.test(t.repeatKey || "") && isValidISODate(t.repeatThrough + "-01") &&
        {repeatMonthlyDay:t.repeatMonthlyDay,repeatThrough:t.repeatThrough,repeatKey:t.repeatKey}),
      date,
      ...cleanDateEstimate(t), ...cleanAdvance(t), ...cleanCashback(t), ...cleanBillFields(t), ...cleanPurchaseSchedule(t), ...cleanCardCycle(t),
      desc: text(t.desc, 120).trim() || "(sem descrição)",
      category: folderCategoryName(text(t.category, 40).trim() || "Outros", ds.profile),
      ...(t.categoryEdited === true ? {categoryEdited:true} : {}),
      account: text(t.account, 40).trim(),
      ...(typeof t.referenceId === "string" && t.referenceId.trim() ? { referenceId: text(t.referenceId, 160).trim() } : {}),
      ...(typeof t.sourceEvidence === "string" && t.sourceEvidence.trim() ? { sourceEvidence: text(t.sourceEvidence, 300).trim() } : {}),
      ...(raw.profile==="pj" && t.weeklyRevenue===true ? {weeklyRevenue:true,
        ...(t.weeklySource && typeof t.weeklySource.account==="string" && t.weeklySource.account.trim() && t.weeklySource.account.length<=120 &&
          isValidISODate(t.weeklySource.date) && CURRENCY_CODES.includes(t.weeklySource.currency) ?
          {weeklySource:{account:t.weeklySource.account,date:t.weeklySource.date,currency:t.weeklySource.currency}} : {}),
        ...(Number.isFinite(t.weeklyImportedAmount) ? {weeklyImportedAmount:t.weeklyImportedAmount}:{})} : {}),
      ...(t.photoSource && /^[a-f0-9]{64}$/.test(t.photoSource.hash) && /^[a-f0-9]{32}$/.test(t.photoSource.row) &&
        Number.isSafeInteger(t.photoSource.occurrence) && t.photoSource.occurrence > 0 ?
        { photoSource: {hash:t.photoSource.hash, row:t.photoSource.row, occurrence:t.photoSource.occurrence} } : {}),
      ...(Number.isInteger(t.sourcePage) && t.sourcePage > 0 ? { sourcePage: t.sourcePage } : {}),
      type: t.type === "receita" ? "receita" : "despesa",
      amount,
      currency: normCur(t.currency),
      installment: typeof t.installment === "string" && RE_PARC.test(t.installment) && t.installment.split("/").every((p) => Number(p) > 0) && Number(t.installment.split("/")[0]) <= Number(t.installment.split("/")[1]) ? t.installment : null,
      totalValue: cleanNum(t.totalValue),
    });
  });
  if (opts?.rejectInvalidTransactions && ds.transactions.length !== raw.transactions.length) return null;
  // Limites: valores numéricos, meses no formato AAAA-MM
  if (Array.isArray(raw.limits)) {
    raw.limits.forEach((L) => {
      const cats = cleanCats(L?.categories, null, preserveContent);
      const amount = cleanNum(L?.amount);
      if (!cats.length || amount == null || amount <= 0) return;
      const versions = [];
      if (Array.isArray(L.versions)) {
        L.versions.forEach((v) => {
          const from = typeof v?.from === "string" && RE_MONTH.test(v.from) ? v.from : null;
          const vAmount = cleanNum(v?.amount);
          const vCats = cleanCats(v?.categories, cats, preserveContent);
          if (from && vAmount != null && vAmount > 0) versions.push({ from, amount: vAmount, categories: vCats });
        });
      }
      if (opts?.rejectInvalidTransactions && Array.isArray(L.versions) && versions.length !== L.versions.length) return;
      if (!versions.length) versions.push({ from: "0000-00", amount, categories: cats });
      versions.sort((a, b) => a.from.localeCompare(b.from));
      const last = versions[versions.length - 1];
      ds.limits.push({
        id: uniqueId(L?.id),
        name: text(L?.name, 60).trim() || cats.join(" + "),
        amount: last.amount,
        categories: last.categories,
        currency: normCur(L?.currency),
        versions,
      });
    });
  }
  if (opts?.rejectInvalidTransactions && ((Array.isArray(raw.metas) && raw.metas.length !== ds.metas.length) || (Array.isArray(raw.limits) && raw.limits.length !== ds.limits.length))) return null;
  applyPersonalCategories(ds);
  ds.transactions.forEach((t) => ensureCat(ds, t.category));
  return ds;
}

/* ---------- Sincronização: mesclar datasets vindos da nuvem ----------
   Regra: por id, vence o de updatedAt mais recente. Ids novos são adicionados.
   Retorna quantos foram criados/atualizados. */
function mergeCloudDatasets(rawList) {
  if (!Array.isArray(rawList)) return { added: 0, updated: 0 };
  let added = 0, updated = 0;
  const pending = new Map();
  for (const raw of rawList) {
    const ds = sanitizeDataset(raw, { preserveIds: true, preserveContent: true, rejectInvalidTransactions: true });
    // Uma pasta corrompida não pode substituir uma versão íntegra.
    if (!ds || !RE_SAFE_ID.test(raw.id) || !cleanISO(raw.updatedAt, null)) continue;
    const duplicate = pending.get(ds.id);
    if (!duplicate || Date.parse(ds.updatedAt) > Date.parse(duplicate.updatedAt)) pending.set(ds.id, ds);
  }
  const changes = [];
  for (const ds of pending.values()) {
    // Uma pasta local que requer reparo ainda tem uma versão. Não a trate
    // como ausente para sobrescrevê-la com uma cópia remota mais antiga.
    const local = Store.loadDataset(ds.id) || Store._rawDataset(ds.id);
    if (!local) { changes.push(ds); added++; }
    else if (Date.parse(ds.updatedAt) > Date.parse(local.updatedAt)) {
      changes.push(ds); updated++;
    }
  }
  Store.saveDatasets(changes, { preserveUpdatedAt: true });
  return { added, updated };
}

// Monta o payload de sincronização (mesmo formato do backup)
function buildSyncPayload() {
  const idx = Store.loadIndex();
  return {
    app: "financas-yg", version: 1, exportedAt: new Date().toISOString(),
    datasets: idx.map((e) => Store.loadDataset(e.id)).filter(Boolean),
  };
}

/* ---------- Backup ---------- */
function exportBackup() {
  // O backup preserva os objetos originais, inclusive registros que precisam
  // de reparo. A leitura da interface não deve reduzir o conteúdo exportado.
  downloadFolderBackup(accountFolderIndex().map(e => Store._rawDataset(e.id)).filter(Boolean), "backup");
}
function downloadFolderBackup(datasets, purpose) {
  if (!datasets.length) { toast("Nada para exportar ainda."); return; }
  const data = {app:"financas-yg", version:1, exportedAt:new Date().toISOString(), datasets};
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `financas-yg-${purpose}-${todayISO()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast("Backup exportado ✔");
}

function safeBackupId(value) {
  return typeof value === "string" && /^[a-z0-9_-]{1,200}$/i.test(value) && !["__proto__","prototype","constructor"].includes(value);
}
function planBackupRestore(rawList, copyMode, restoreInvoicePayments = false) {
  const existing = accountFolderIndex().map(e => Store._rawDataset(e.id)).filter(Boolean);
  const seen = new Set(), changes = [];
  const availablePayments = [];
  let priorSettings = false;
  let added = 0, created = 0, retained = 0;
  for (const raw of rawList) {
    const issue = unsupportedFinancialValue(raw);
    if (issue) throw new Error(`Pasta “${String(raw?.name || "do backup").slice(0,80)}”: ${issue}.`);
    const ds = sanitizeDataset(raw, {preserveIds:!copyMode, preserveContent:true, rejectInvalidTransactions:true});
    if (!ds) throw new Error("O backup contém dados ou datas incompatíveis. Nenhuma pasta foi restaurada.");
    if (copyMode) {
      ds.name = `${ds.name} · cópia`; changes.push(ds); created++; added += ds.transactions.length;
      continue;
    }
    if (!safeBackupId(raw.id) || !RE_SAFE_ID.test(raw.id) || seen.has(raw.id) ||
        ["transactions","metas","limits"].some(key => ds[key].some((item,i) => item.id !== raw[key]?.[i]?.id))) {
      throw new Error("Há identificadores ausentes ou repetidos no backup. Use Criar cópia para abrir esses dados em pastas separadas.");
    }
    seen.add(raw.id);
    const current = existing.find(folder => folder.id === ds.id);
    if (!current) {
      if (Store._rawDataset(ds.id) || (typeof Cloud !== "undefined" && Cloud.isReservedFolderId?.(ds.id)) ||
          existing.some(folder => folder.name === ds.name && folder.createdAt === ds.createdAt)) {
        throw new Error(`“${ds.name}” já tem uma cópia ou um vínculo anterior. Use Criar cópia para restaurar separadamente.`);
      }
      changes.push(ds); created++; added += ds.transactions.length;
      continue;
    }
    if (!Store.loadDataset(current.id)) throw new Error(`“${ds.name}” precisa de recuperação. Use Criar cópia para manter as duas versões.`);
    const currentIds = new Set(current.transactions.map(t => t.id));
    const missing = ds.transactions.filter(t => !currentIds.has(t.id));
    retained += ds.transactions.length - missing.length;
    const result = {...current, transactions:[...current.transactions,...missing]};
    let modified = missing.length > 0;
    for (const key of ["categories","metas","limits"]) {
      const items = current[key] || [];
      const identity = key === "categories" ? item => stripAccents(item.name) : item => item.id;
      const ids = new Set(items.map(identity));
      const extra = ds[key].filter(item => !ids.has(identity(item)));
      if (extra.length) { result[key] = [...items,...extra]; modified = true; }
    }
    // Um mês sem baixa também pode ser uma fatura reaberta pelo usuário.
    for (const [month,payment] of Object.entries(ds.c6InvoicePayments || {})) {
      if (current.c6InvoicePayments?.[month]) continue;
      availablePayments.push([ds.id,month,payment]);
      if (restoreInvoicePayments) {
        result.c6InvoicePayments = {...result.c6InvoicePayments,[month]:payment};
        modified = true;
      }
    }
    if (ds.limits.some(limit => {
      const present = current.limits?.find(item => item.id === limit.id);
      return present && limit.versions.some(v => !present.versions?.some(p => p.from === v.from));
    }) || ds.metas.some(meta => {
      const present = current.metas?.find(item => item.id === meta.id);
      return present && meta.saved != null && present.saved !== meta.saved;
    }) || ds.weekly?.accounts.some(account => !current.weekly?.accounts?.includes(account))) priorSettings = true;
    if (modified) changes.push(result);
    added += missing.length;
  }
  return {changes, added, created, retained, availablePayments, priorSettings};
}
function importBackup(file, copyMode = false, preview = false) {
  if (!file) return;
  const owner = accountFolderOwner();
  if (!owner) { showFolderLogin(); return; }
  if (file.size > 20 * 1024 * 1024) { toast("Arquivo de backup grande demais (máx. 20 MB)."); return; }
  const reader = new FileReader();
  reader.onload = async () => {
    if (owner !== accountFolderOwner()) { toast("A conta mudou. Selecione o backup novamente."); return; }
    try {
      const data = JSON.parse(reader.result);
      if (!data || data.app !== "financas-yg" || !Array.isArray(data.datasets) || (data.version != null && data.version !== 1)) throw new Error("formato");
      // Valida tudo antes de escrever; arquivos parcialmente inválidos não
      // geram pastas incompletas nem sucesso aparente com totais alterados.
      const review = plan => askConfirm(copyMode ? "Criar cópias das pastas?" : "Restaurar backup?",
        `${plan.created} pasta(s) nova(s) · ${plan.added} lançamento(s) para incluir · ${plan.retained} já presente(s). As edições existentes serão preservadas.` +
        (plan.availablePayments.length ? `\nO backup registra ${plan.availablePayments.length} fatura(s) C6 como paga(s) que estão sem baixa na pasta.` : "") +
        (plan.priorSettings ? "\nHá diferenças nas metas, limites ou configurações semanais. Use Criar cópia para consultar a versão do backup." : ""),
        selected => save(plan,selected), {confirmLabel:copyMode ? "Criar cópias" : "Restaurar",
          checkboxLabel:plan.availablePayments.length ? "Também marcar essas faturas como pagas, com a data e o valor do backup" : ""});
      const save = (approved, restorePayments = false) => {
        if (owner !== accountFolderOwner()) return;
        try {
          // Replanejar aqui inclui edições que chegaram enquanto o resumo estava aberto.
          const next = preview ? planBackupRestore(data.datasets, copyMode, restorePayments) : approved;
          if (["added","created","retained","priorSettings"].some(key => approved[key] !== next[key]) ||
              JSON.stringify(approved.availablePayments) !== JSON.stringify(next.availablePayments)) { review(next); return; }
          if (!next.changes.length) { toast("Nenhuma alteração aplicada. Os lançamentos existentes foram preservados."); return; }
          Store.saveDatasets(next.changes);
          renderFolders();
          toast(`${next.added} lançamento(s) adicionado(s) · ${next.created} pasta(s) criada(s).` +
            (restorePayments ? ` ${next.availablePayments.length} baixa(s) de fatura restaurada(s).` : ""));
        } catch (error) { if (error.name !== "StorageError") toast(error.message); }
      };
      // Em um aparelho novo o catálogo local pode ainda não conhecer a pasta.
      // Confira sua existência antes de tratar o ID do backup como novo.
      if (preview && !copyMode && data.datasets.some(ds => safeBackupId(ds?.id) && !Cloud.ownsFolder(ds.id))) {
        if (!await Cloud.syncNow({fresh:true})) throw new Error("Não foi possível conferir as pastas da conta. Tente restaurar novamente quando a sincronização estiver disponível.");
        if (owner !== accountFolderOwner()) throw new Error("A conta mudou. Selecione o backup novamente.");
      }
      const plan = planBackupRestore(data.datasets, copyMode);
      if (!plan.changes.length && !plan.availablePayments.length && !plan.priorSettings) { toast("Este backup já está na conta."); return; }
      if (preview) review(plan);
      else save(plan);
    } catch (error) {
      if (error.name === "StorageError") return; // Store já mostrou a causa real
      toast(error instanceof SyntaxError || error.message === "formato" ? "Formato de backup inválido." : error.message);
    }
  };
  reader.onerror = () => toast("Não foi possível ler o backup. Selecione o arquivo novamente.");
  reader.onabort = () => toast("Leitura do backup cancelada.");
  reader.readAsText(file);
}

/* ---------- Eventos globais ---------- */
document.addEventListener("DOMContentLoaded", () => {
  renderFolders();
  let shownOwner = accountFolderOwner();
  document.addEventListener("fyg:cloudstate", () => {
    const owner = accountFolderOwner();
    const opened = Dashboard.getImportTargetId();
    if (owner === shownOwner && (!opened || (owner && Cloud.ownsFolder(opened)))) return;
    if (shownOwner) {
      Dashboard.closeFolder();
      closeNameModal(); closeConfirmModal();
      $$(".modal-backdrop").forEach(el => el.classList.add("hidden"));
      $$("dialog[open]").forEach(el => el.close());
      showScreen("screen-home");
    }
    shownOwner = owner;
    renderFolders();
    if (owner && loginFromFolders) {
      loginFromFolders = false;
      if (!Cloud.getAuthOptions?.()?.recoveryActive && !$("#screen-account").classList.contains("hidden")) {
        $("#home-account").open = false;
        goHome();
      }
    }
  });

  $("#btn-back").addEventListener("click", returnToPreviousScreen);

  // Home: ações principais
  let uploadOwner, backupOwner, backupCopy = false;
  $("#card-upload").addEventListener("click", () => {
    uploadOwner = accountFolderOwner();
    if (uploadOwner) $("#file-input").click(); else showFolderLogin();
  });
  $("#file-input").addEventListener("change", (ev) => {
    const file = ev.target.files[0];
    if (file && uploadOwner && uploadOwner === accountFolderOwner()) Importer.handleFile(file);
    ev.target.value = "";
  });
  $("#card-new").addEventListener("click", () => {
    const owner = accountFolderOwner();
    if (!owner) { showFolderLogin(); return; }
    askName("Nome da nova pasta", "Minhas finanças", (name) => {
      if (accountFolderOwner() !== owner) return;
      const ds = Store.createDataset(name);
      Store.saveDataset(ds);
      Dashboard.open(ds.id);
      toast("Pasta criada! Adicione sua primeira transação 👇");
      setTimeout(() => { if (Cloud.ownsFolder(ds.id) && Dashboard.getImportTargetId() === ds.id) Dashboard.openTxModal(null); }, 350);
    });
  });

  // Home: pastas (delegação de eventos)
  $("#folders-grid").addEventListener("click", (ev) => {
    if (ev.target.closest("[data-folder-login]")) { showFolderLogin(); return; }
    const card = ev.target.closest(".folder-card");
    if (!card) return;
    const id = card.dataset.id;
    if (!accountFolderOwner() || !Cloud.ownsFolder(id)) { renderFolders(); return; }
    const action = ev.target.closest("[data-action]")?.dataset.action;
    if (action === "rename") { ev.stopPropagation(); startRenameFolder(card, id); return; }
    if (action === "delete") {
      ev.stopPropagation();
      const original = Store._rawDataset(id);
      if (!original) { renderFolders(); return; }
      askConfirm("Excluir pasta?", `A pasta "${original.name}" e todas as suas transações serão apagadas. Essa ação não pode ser desfeita.`, () => {
        if (!Cloud.ownsFolder(id)) return;
        if (Store.datasetChanged(original)) {
          renderFolders();
          toast("A pasta mudou. Confira os lançamentos antes de confirmar a exclusão novamente.");
          return;
        }
        Store.deleteDataset(id);
        renderFolders();
        toast("Pasta excluída.");
      });
      return;
    }
    if (ev.target.closest(".folder-name-input")) return; // editando nome
    Dashboard.open(id);
  });

  // Backup
  $("#btn-export-backup").addEventListener("click", exportBackup);
  $("#btn-cloud-offline-recovery")?.addEventListener("click", () => Cloud.exportOfflineRecovery());
  function selectBackup(copyMode) {
    backupOwner = accountFolderOwner();
    backupCopy = copyMode;
    if (backupOwner) $("#backup-input").click(); else showFolderLogin();
  }
  $("#btn-import-backup").addEventListener("click", () => selectBackup(false));
  $("#btn-copy-backup")?.addEventListener("click", () => selectBackup(true));
  $("#backup-input").addEventListener("change", (ev) => {
    const file = ev.target.files[0];
    if (file && backupOwner && backupOwner === accountFolderOwner()) importBackup(file, backupCopy, true);
    ev.target.value = "";
  });

  // Modal de nome
  $("#btn-name-ok").addEventListener("click", () => {
    const name = $("#modal-name-input").value.trim();
    if (!name) { $("#modal-name-input").focus(); return; }
    const cb = nameCallback;
    closeNameModal();
    if (cb) cb(name);
  });
  $("#btn-name-cancel").addEventListener("click", closeNameModal);
  // Máscara de moeda condicional: só quando o prompt está em modo dinheiro
  $("#modal-name-input").addEventListener("input", (ev) => {
    if (ev.target.dataset.money === "1") maskMoneyEl(ev.target);
  });
  $("#modal-name-input").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") $("#btn-name-ok").click();
    if (ev.key === "Escape") closeNameModal();
  });

  // Modal de confirmação
  $("#btn-confirm-ok").addEventListener("click", () => {
    const cb = confirmCallback;
    closeConfirmModal();
    if (cb) cb();
  });
  $("#btn-confirm-cancel").addEventListener("click", closeConfirmModal);

  // Fechar modais clicando fora
  $$(".modal-backdrop").forEach((bd) => {
    bd.addEventListener("mousedown", (ev) => {
      if (ev.target === bd) bd.classList.add("hidden");
    });
  });
});
