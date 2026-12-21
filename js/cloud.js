/* ===== Finanças YG — sincronização na nuvem (Supabase) =====
   Segurança:
   - Login com e-mail + senha (Supabase Auth). Os dados na nuvem são
     protegidos por RLS (Row Level Security): o banco só entrega as linhas
     cujo dono é o usuário logado — mesmo alguém com a chave "anon" não lê nada.
   - A URL do projeto e a chave "anon" NÃO são segredos (são públicas por
     design); mesmo assim ficam fora do código: você cola uma vez por aparelho
     e ficam salvas só no navegador.
   - Tudo que chega da nuvem passa pela mesma sanitização dos backups. */
"use strict";

const Cloud = (() => {
  const CFG_STORAGE = "fyg:supabase-config";   // {url, anonKey} por aparelho
  const AUTOSYNC_STORAGE = "fyg:cloud-autosync";
  const AUTH_REDIRECT_URL = "https://financas-yg.vercel.app/";
  const officialSite = location.origin + "/" === AUTH_REDIRECT_URL;
  const TABLE = "pastas";

  // Conexão padrão do projeto — embutida para não precisar colar em cada
  // aparelho. A chave "publishable" é pública por design (o Supabase diz:
  // "can be safely shared publicly"); a proteção real é o login + RLS.
  const DEFAULT_URL = "https://mhgagjhwsjjjwwvopjgu.supabase.co";
  const DEFAULT_KEY = "sb_publishable_fB3B_MW3VgJBcJpUbN1wvg_1Glbr2r5";

  const OWNERS_STORAGE = "fyg:cloud-owners:v1";
  const REPAIR_BACKUP_PREFIX = "fyg:cloud-repair-backup:v1:";
  const RETRY_MS = [5000, 15000, 30000, 60000, 120000, 300000];
  const REQUEST_MS = 20000;
  const PULL_MS = 30000;
  let client = null, clientCfg = null, session = null, activeOwner = "";
  let syncing = false, applyingRemote = false;
  let pushTimer = null, nextRetryAt = null, retryAttempt = 0;
  let pullTimer = null;
  let authSubscription = null, connectionVersion = 0;
  let syncPromise = null, syncVersion = -1;
  let lastRemoteRows = null;
  let queueDurable = true, lastError = "", authRequired = false;
  let accountConflictCount = 0, revisionCounter = 0;
  // Diagnóstico da conexão atual, reavaliado a cada leitura completa da nuvem.
  // Os registros inválidos continuam no servidor e nunca viram uma inserção nova.
  let invalidRemoteIds = new Set();
  let mergeConflictIds = new Set();
  let repairableRemoteCount = 0, repairableDateCount = 0, repairDatePreview = [];
  let repairing = false, lastRepairCount = 0, repairRequest = null;
  let passkeysEnabled = null, signupsAllowed = null, authOptionsLoading = false, authOptionsError = "";
  let authOperation = null, authSettingsRequest = null, authCooldownTimer = null, linkCooldownUntil = 0;
  let authSettingsRetryAt = 0;
  let pendingCodeEmail = "", recoveryOwner = "";
  let signingOut = null;
  const authCallbackParameters = String(location.hash || "") + "&" + String(location.search || "");
  const authCallbackError = /(?:^|[?#&])error_code=otp_expired(?:&|$)/.test(authCallbackParameters)
    ? "Este link de acesso expirou ou já foi usado. Peça um novo e use somente o e-mail mais recente."
    : /(?:^|[?#&])(?:error|error_code)=/.test(authCallbackParameters)
      ? "Não foi possível validar este link de acesso. Peça um novo ou entre com e-mail e senha." : "";
  const queues = new Map();
  const queueReads = new Map();
  const requests = new Set();
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const validId = (id) => typeof id === "string" && /^[a-z0-9_-]{1,200}$/i.test(id) && !["__proto__", "prototype", "constructor"].includes(id);
  const validOwner = (owner) => typeof owner === "string" && /^https:\/\/[a-z0-9-]+\.supabase\.co\|[a-z0-9_-]+$/i.test(owner);
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const revision = () => Date.now().toString(36) + (++revisionCounter).toString(36) + Math.random().toString(36).slice(2, 9);
  const ownerFor = (s) => clientCfg && validId(s?.user?.id) ? `${clientCfg.url}|${s.user.id}` : "";
  const matchesClientCfg = () => {
    const cfg = getCfg();
    return !!clientCfg && cfg?.url === clientCfg.url && cfg?.anonKey === clientCfg.anonKey;
  };
  const ownerParts = (owner) => { const at = owner.lastIndexOf("|"); return { url: owner.slice(0, at), userId: owner.slice(at + 1) }; };
  const queueKey = (owner) => "fyg:cloud-queue:v1:" + owner;
  const isAuto = () => { try { return localStorage.getItem(AUTOSYNC_STORAGE) !== "0"; } catch { return false; } };
  const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;
  let ledger = { version: 1, owners: Object.create(null), projects: Object.create(null) };
  function refreshLedger() {
    try {
      const raw = JSON.parse(localStorage.getItem(OWNERS_STORAGE));
      if (raw?.version !== 1) return;
      for (const [id, owner] of Object.entries(raw.owners || {})) if (validId(id) && validOwner(owner)) ledger.owners[id] = owner;
      for (const [project, migrated] of Object.entries(raw.projects || {})) if (/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(project) && migrated === true) ledger.projects[project] = true;
    } catch { /* nenhum dado financeiro é alterado */ }
  }
  refreshLedger();

  function getFolderOwner() {
    return session && activeOwner && matchesClientCfg() ? activeOwner : null;
  }
  function ownsFolder(id) {
    const owner = getFolderOwner();
    if (!owner || ledger.owners[id] !== owner) return false;
    const q = loadQueue(owner);
    return !own(q.deletes, id) && (q.base[id]?.listed === true || pendingCreation(q, id));
  }
  function isReservedFolderId(id) {
    refreshLedger();
    const owner = getFolderOwner();
    const q = owner && loadQueue(owner);
    return own(ledger.owners,id) || !!(q && (own(q.base,id) || own(q.deletes,id) || own(q.dirty,id)));
  }

  function visibleFolderIds() {
    return Object.keys(ledger.owners).filter(ownsFolder).sort().join("|");
  }

  function pendingCreation(q, id) {
    return q.dirty[id]?.create === true && !q.base[id];
  }

  function localDatasets() {
    if (typeof Store !== "undefined") return Store.loadIndex().map((entry) => Store._rawDataset(entry.id)).filter(Boolean);
    return typeof buildSyncPayload === "function" ? buildSyncPayload().datasets : [];
  }

  function localDataset(id) {
    return typeof Store !== "undefined" ? Store._rawDataset(id) : localDatasets().find((ds) => ds.id === id) || null;
  }

  function newQueue() { return { version: 1, dirty: Object.create(null), deletes: Object.create(null), base: Object.create(null), conflicts: [], lastSyncedAt: null }; }

  function loadQueue(owner, reload = false) {
    if (!reload && queues.has(owner)) return queues.get(owner);
    let q = newQueue();
    try {
      const raw = JSON.parse(localStorage.getItem(queueKey(owner)));
      if (raw?.version === 1) {
        for (const field of ["dirty", "deletes", "base"]) {
          if (!raw[field] || typeof raw[field] !== "object" || Array.isArray(raw[field])) continue;
          for (const [id, value] of Object.entries(raw[field])) {
            if (validId(id) && value && typeof value === "object") q[field][id] = value;
          }
        }
        q.conflicts = Array.isArray(raw.conflicts) ? raw.conflicts.filter((c) => c && validId(c.sourceId) && validId(c.copyId) && typeof c.digest === "string") : [];
        q.lastSyncedAt = typeof raw.lastSyncedAt === "string" ? raw.lastSyncedAt : null;
      }
      // Migra a fila de exclusões da versão anterior, sem apagá-la antes de confirmar.
      const { url, userId } = ownerParts(owner);
      const deleted = JSON.parse(localStorage.getItem(`fyg:cloud-deletes:${url}:${userId}`));
      if (Array.isArray(deleted)) deleted.filter(validId).forEach((id) => {
        if (!own(q.deletes, id)) q.deletes[id] = { rev: revision() };
        if (!own(ledger.owners, id)) ledger.owners[id] = owner;
      });
    } catch { /* a varredura das pastas recupera envios sem confirmação */ }
    queues.set(owner, q);
    queueReads.set(owner, clone(q));
    return q;
  }

  // Mescla só os metadados da fila entre abas. Remover uma revisão confirmada
  // jamais remove uma revisão nova gravada por outra aba durante a requisição.
  function mergeQueueFromDisk(owner, q) {
    const previous = queueReads.get(owner) || newQueue();
    let disk;
    try { disk = JSON.parse(localStorage.getItem(queueKey(owner))); } catch { return; }
    if (disk?.version !== 1) return;
    for (const field of ["dirty", "deletes", "base"]) {
      const keys = new Set([...Object.keys(disk[field] || {}), ...Object.keys(previous[field] || {})]);
      for (const id of keys) {
        if (!validId(id)) continue;
        const before = previous[field]?.[id], remote = disk[field]?.[id], local = q[field][id];
        if (canonical(remote) === canonical(before)) continue;
        if (canonical(local) === canonical(before)) {
          if (remote && typeof remote === "object") q[field][id] = clone(remote);
          else delete q[field][id];
        } else if (remote && typeof remote === "object") {
          if (!local || field !== "base" && String(remote.queuedAt || "") > String(local.queuedAt || "") || field === "base" && Date.parse(remote.version || 0) > Date.parse(local.version || 0)) q[field][id] = clone(remote);
        }
      }
    }
    for (const entry of Array.isArray(disk.conflicts) ? disk.conflicts : []) {
      if (entry && validId(entry.sourceId) && validId(entry.copyId) && typeof entry.digest === "string" && !q.conflicts.some((v) => v.sourceId === entry.sourceId && v.digest === entry.digest)) q.conflicts.push(entry);
    }
    for (const id of Object.keys(q.dirty)) if (own(q.deletes, id)) {
      if (localDataset(id)) delete q.deletes[id];
      else delete q.dirty[id];
    }
  }

  function persistMetadata() {
    try {
      refreshLedger();
      localStorage.setItem(OWNERS_STORAGE, JSON.stringify(ledger));
      for (const [owner, q] of queues) {
        mergeQueueFromDisk(owner, q);
        localStorage.setItem(queueKey(owner), JSON.stringify(q));
        queueReads.set(owner, clone(q));
        const { url, userId } = ownerParts(owner);
        localStorage.removeItem(`fyg:cloud-deletes:${url}:${userId}`);
      }
      queueDurable = true;
      return true;
    } catch {
      queueDurable = false;
      lastError = "Os dados estão salvos localmente, mas não foi possível guardar a fila de sincronização. Exporte um backup e libere espaço.";
      return false;
    }
  }

  function requireDurableQueue() {
    if (!persistMetadata()) throw Object.assign(new Error(lastError), { name: "QueueStorageError" });
  }

  function markDirty(owner, id, create = false) {
    const q = loadQueue(owner);
    const newFolder = !q.base[id] && (create || pendingCreation(q, id));
    q.dirty[id] = { rev: revision(), queuedAt: new Date().toISOString(), ...(newFolder ? {create:true} : {}) };
    delete q.deletes[id];
  }

  // A assinatura usa o conteúdo persistido, sem regenerar IDs nem decidir por relógios.
  function canonical(value, root = true) {
    if (Array.isArray(value)) return "[" + value.map((v) => canonical(v, false)).join(",") + "]";
    if (value && typeof value === "object") return "{" + Object.keys(value).filter((key) => !(root && key === "updatedAt")).sort().map((key) => JSON.stringify(key) + ":" + canonical(value[key], false)).join(",") + "}";
    return JSON.stringify(value);
  }

  async function fingerprint(text) {
    if (typeof crypto !== "undefined" && crypto.subtle && typeof TextEncoder !== "undefined") {
      const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
      return "sha256:" + Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
    // Contextos antigos sem Web Crypto usam comparação exata, nunca um hash fraco.
    return "json:" + text;
  }

  const repairBackupPrefix = (owner) => REPAIR_BACKUP_PREFIX + encodeURIComponent(owner) + ":";
  const recoveryPrefix = owner => "fyg:offline-recovery:v1:" + encodeURIComponent(owner) + ":";
  function recoveryKeys(owner) {
    if (!owner) return [];
    const prefix = recoveryPrefix(owner), keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    return keys;
  }
  function preserveOfflineEdit(owner, id, dataset) {
    if (ledger.owners[id] !== owner || dataset?.id !== id) return;
    const prefix = recoveryPrefix(owner) + id + ":";
    const value = JSON.stringify(dataset);
    if (recoveryKeys(owner).some(key => key.startsWith(prefix) && localStorage.getItem(key) === value)) return;
    // Não aposente a pendência se não foi possível guardar a versão editada.
    let key;
    do { key = prefix + uid(); } while (localStorage.getItem(key) !== null);
    localStorage.setItem(key, value);
    if (localStorage.getItem(key) !== value) throw new Error("Não foi possível guardar a recuperação das alterações deste aparelho.");
  }
  function exportOfflineRecovery() {
    const owner = getFolderOwner();
    if (!owner) return false;
    try {
      const datasets = recoveryKeys(owner).map(key => {
        const ds = JSON.parse(localStorage.getItem(key));
        const [sourceId, copyId] = key.slice(recoveryPrefix(owner).length).split(":");
        if (!ds || ds.id !== sourceId || !validId(copyId)) throw new Error("Cópia inválida.");
        return { ...ds, id:copyId, name:String(ds.name || "Pasta") + " · recuperação" };
      });
      if (!datasets.length) return false;
      downloadFolderBackup(datasets, "recuperacao");
      return true;
    } catch { setStatus("Não foi possível baixar a recuperação. As cópias permanecem neste navegador.", "err"); return false; }
  }
  function readRepairBackups(owner) {
    if (!owner) return [];
    const prefix = repairBackupPrefix(owner), { url, userId } = ownerParts(owner);
    const entries = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const value = localStorage.getItem(key), entry = JSON.parse(value);
      if (entry?.version !== 1 || entry.project !== url || entry.userId !== userId || !validId(entry.id) || entry.dataset?.id !== entry.id) throw new Error("Backup de reparo inválido.");
      entries.push({ key, value, entry });
    }
    return entries;
  }

  function hasRepairBackup() {
    try { return readRepairBackups(activeOwner).length > 0; } catch { return false; }
  }

  function saveRepairBackup(row, analysis, digest, owner, sourceKind = "cloud", sourceRevision = null) {
    try {
      // Backups anteriores sem sourceKind são originais da nuvem. Uma cópia
      // local nunca substitui esse original, mesmo quando os conteúdos coincidem.
      const existing = readRepairBackups(owner).find(({ entry }) => entry.id === row.id && (entry.sourceKind || "cloud") === sourceKind && (entry.sourceRevision || null) === sourceRevision && entry.sourceVersion === row.updated_at && canonical(entry.dataset, false) === canonical(row.data, false));
      if (existing) {
        if (localStorage.getItem(existing.key) !== existing.value) throw new Error("Backup alterado durante a conferência.");
        return;
      }
      const { url, userId } = ownerParts(owner);
      const entry = { version: 1, purpose: "legacy-date-repair", project: url, userId, id: row.id,
        sourceKind, sourceRevision, sourceVersion: row.updated_at, sourceDigest: digest, savedAt: new Date().toISOString(),
        dataset: clone(row.data), changes: clone(analysis?.changes || []) };
      const value = JSON.stringify(entry);
      let key;
      do { key = repairBackupPrefix(owner) + row.id + ":" + revision(); } while (localStorage.getItem(key) !== null);
      // Uma chave nova por original preserva backups de outras abas e revisões.
      localStorage.setItem(key, value);
      if (localStorage.getItem(key) !== value) throw new Error("Não foi possível conferir a gravação.");
    } catch {
      throw Object.assign(new Error("A correção foi interrompida: não foi possível salvar e conferir o backup original neste navegador. Libere espaço antes de tentar novamente; esta pasta não foi alterada."), { name: "RepairBackupError" });
    }
  }

  function exportRepairBackup() {
    if (!activeOwner || !session) { setStatus("Entre na conta de origem para baixar o backup da correção.", "err"); return false; }
    try {
      const entries = readRepairBackups(activeOwner).map(({ entry }) => entry);
      if (!entries.length) { setStatus("Não há backup de correção para esta conta neste navegador."); return false; }
      const data = { app: "financas-yg", version: 1, purpose: "legacy-date-repair", exportedAt: new Date().toISOString(),
        datasets: entries.map((entry) => entry.dataset), repairs: entries };
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = `financas-yg-antes-da-correcao-${todayISO()}.json`;
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      return true;
    } catch { setStatus("Não foi possível baixar o backup da correção. Os originais continuam guardados neste navegador.", "err"); return false; }
  }

  function getSyncState() {
    const owners = new Set(Object.values(ledger.owners));
    if (activeOwner) owners.add(activeOwner);
    let pendingUploads = 0, pendingDeletes = 0, otherAccountPending = 0;
    for (const owner of owners) {
      const q = loadQueue(owner);
      const uploads = Object.keys(q.dirty).length, deletes = Object.keys(q.deletes).length;
      if (!activeOwner || owner === activeOwner) { pendingUploads += uploads; pendingDeletes += deletes; }
      else otherAccountPending += uploads + deletes;
    }
    const q = activeOwner ? loadQueue(activeOwner) : null;
    const pendingCount = pendingUploads + pendingDeletes;
    const invalidRemoteCount = activeOwner ? invalidRemoteIds.size : 0;
    const blockedPendingCount = q ? [...new Set([...invalidRemoteIds, ...mergeConflictIds])].filter((id) => own(q.dirty, id) || own(q.deletes, id)).length : 0;
    const error = lastError || (invalidRemoteCount
      ? `${invalidRemoteCount} pasta(s) da nuvem têm dados inválidos e foram preservadas sem alterações. Confira essas pastas antes de sincronizá-las.` : null);
    const unlinkedCount = localDatasets().filter((ds) => !own(ledger.owners, ds.id) && !q?.base[ds.id]?.archived).length;
    const connected = !!session, autoSync = isAuto();
    let status = "local";
    if (syncing) status = "syncing";
    else if (!queueDurable) status = "error";
    else if (authRequired || (!connected && pendingCount)) status = "auth-required";
    else if (pendingCount && isOffline()) status = "offline";
    else if (pendingCount) status = error ? "error" : "pending";
    else if (error || accountConflictCount) status = "error";
    else if (connected && q?.lastSyncedAt) status = "synced";
    else if (unlinkedCount) status = "unlinked";
    // Shared account identity for document uploads and stale-response guards.
    // Never expose access/refresh tokens through UI state events.
    return { status, connected, owner: connected ? activeOwner : null, autoSync, pendingUploads, pendingDeletes, pendingCount, otherAccountPending, unlinkedCount,
      lastSyncedAt: q?.lastSyncedAt || null, nextRetryAt, error, conflictCount: q?.conflicts.filter(item => mergeConflictIds.has(item.sourceId) && ownsFolder(item.copyId)).length || 0,
      accountConflictCount, invalidRemoteCount, blockedPendingCount, mergeConflictCount: mergeConflictIds.size, queueDurable,
      repairableRemoteCount, repairableDateCount, repairDatePreview: repairDatePreview.map((pair) => ({ ...pair })),
      repairing, hasRepairBackup: hasRepairBackup(), lastRepairCount };
  }

  function publishState() {
    const state = getSyncState();
    const recovery = $("#btn-cloud-offline-recovery");
    if (recovery) {
      let hasCopies = false;
      try { hasCopies = recoveryKeys(getFolderOwner()).length > 0; } catch { /* armazenamento indisponível */ }
      recovery.classList.toggle("hidden", !hasCopies);
    }
    let message;
    if (!state.queueDurable) message = state.error;
    else if (state.repairing) message = "Conferindo o backup e corrigindo somente as datas antigas identificadas…";
    else if (state.status === "syncing") message = "Sincronizando as alterações salvas neste aparelho…";
    else if (state.pendingCount) {
      const count = `${state.pendingCount} alteração(ões) salva(s) neste aparelho, aguardando envio.`;
      if (state.status === "auth-required") message = count + " Entre novamente na conta de origem.";
      else if (!state.autoSync) message = count + " A sincronização automática está desligada.";
      else if (state.status === "offline") message = count + " O envio será retomado quando a conexão voltar com o app aberto.";
      else message = count + (state.nextRetryAt ? " Nova tentativa automática com o app aberto." : "");
      if (state.error) message += " " + state.error;
    } else if (state.error) message = state.error;
    else if (state.status === "unlinked") message = state.connected
      ? "Há pastas locais sem vínculo. Vincule-as explicitamente à conta desejada para enviá-las."
      : "Há pastas locais sem vínculo. Entre na conta desejada para vincular e enviar essas pastas.";
    else if (state.accountConflictCount) message = "Uma pasta da nuvem coincide com dados de outra conta neste aparelho. As duas versões foram mantidas nos seus locais de origem.";
    else if (state.status === "synced") message = "Tudo sincronizado ✔" + (state.conflictCount ? " Versões divergentes foram preservadas em pastas de conflito." : "");
    else message = "Seus dados estão salvos neste aparelho.";
    if (!state.repairing && state.lastRepairCount) message += ` ${state.lastRepairCount} pasta(s) corrigida(s); o backup original está disponível para baixar.`;
    setStatus(message, state.status === "synced" ? "ok" : state.status === "error" ? "err" : state.pendingCount ? "warn" : "");
    if (typeof CustomEvent !== "undefined" && document.dispatchEvent) document.dispatchEvent(new CustomEvent("fyg:cloudstate", { detail: state }));
  }

  function cancelPull() { clearTimeout(pullTimer); pullTimer = null; }
  function cancelSchedule() { clearTimeout(pushTimer); pushTimer = null; nextRetryAt = null; cancelPull(); }
  function cancelRequests() { for (const request of requests) request.cancel(); }

  // A leitura periódica só existe enquanto a página está visível. Não é um
  // serviço em segundo plano: fechar o app ou desligar autosync interrompe-a.
  function schedulePull(delay = PULL_MS) {
    cancelPull();
    if (!session || !isAuto() || isOffline() || authRequired || pushTimer || document.visibilityState === "hidden") return;
    const version = connectionVersion, owner = activeOwner, c = client;
    pullTimer = setTimeout(() => {
      pullTimer = null;
      if (current(c, version, owner) && isAuto() && !isOffline() && document.visibilityState !== "hidden") syncNow({ automatic: true, poll: true });
    }, delay);
  }

  function scheduleSync(delay = 1500) {
    if (!session || !isAuto() || isOffline()) { publishState(); return; }
    cancelSchedule();
    const version = connectionVersion;
    nextRetryAt = new Date(Date.now() + delay).toISOString();
    pushTimer = setTimeout(() => {
      pushTimer = null; nextRetryAt = null;
      if (version === connectionVersion && session && isAuto()) syncNow({ automatic: true });
    }, delay);
    publishState();
  }

  function retryPending() {
    const q = activeOwner ? loadQueue(activeOwner) : null;
    if (!q || !Object.keys(q.dirty).length && !Object.keys(q.deletes).length || authRequired) return;
    scheduleSync(RETRY_MS[Math.min(retryAttempt++, RETRY_MS.length - 1)]);
  }

  function current(c, version, owner) { return c === client && version === connectionVersion && matchesClientCfg() && !!session && owner === activeOwner; }
  function assertCurrent(c, version, owner) {
    if (c === client && !matchesClientCfg()) { resetConnection(); refreshUI(); }
    if (!current(c, version, owner)) throw Object.assign(new Error("Operação cancelada."), { name: "AbortError" });
  }

  async function request(query) {
    const controller = new AbortController();
    let timer, rejectWait;
    const interrupted = new Promise((_, reject) => { rejectWait = reject; });
    const active = { cancel() { clearTimeout(timer); controller.abort(); rejectWait(Object.assign(new Error("Operação cancelada."), { name: "AbortError" })); } };
    requests.add(active);
    timer = setTimeout(() => { controller.abort(); rejectWait(Object.assign(new Error("A nuvem não respondeu a tempo."), { name: "TimeoutError" })); }, REQUEST_MS);
    try {
      const response = await Promise.race([typeof query.abortSignal === "function" ? query.abortSignal(controller.signal) : query, interrupted]);
      if (response?.error) throw response.error;
      return response;
    } finally { clearTimeout(timer); requests.delete(active); }
  }

  function getCfg() {
    if (officialSite) return { url: DEFAULT_URL, anonKey: DEFAULT_KEY };
    try {
      const c = JSON.parse(localStorage.getItem(CFG_STORAGE));
      if (c && /^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(c.url) && typeof c.anonKey === "string" && c.anonKey.length > 20) return c;
    } catch { /* config local inválida: cai no padrão */ }
    if (DEFAULT_URL && DEFAULT_KEY.length > 20) return { url: DEFAULT_URL, anonKey: DEFAULT_KEY };
    return null;
  }

  function sessionStorageKey(cfg) {
    // Mantém a chave padrão do SDK para preservar sessões existentes.
    const project = /^https:\/\/([a-z0-9-]+)\.supabase\.co$/i.exec(cfg?.url);
    return project ? "sb-" + project[1] + "-auth-token" : null;
  }

  function setStatus(msg, cls) {
    const el = $("#cloud-status");
    if (!el) return;
    el.textContent = msg || "";
    el.className = "drive-status" + (cls ? " " + cls : "");
  }

  function refreshUI() {
    const connected = !!session;
    $("#cloud-login").classList.toggle("hidden", connected);
    $("#cloud-connected").classList.toggle("hidden", !connected);
    $("#cloud-cfg-hint").classList.toggle("hidden", !!getCfg());
    if (connected) {
      $("#cloud-user").textContent = session.user?.email || "";
      $("#cloud-autosync").checked = isAuto();
    }
    $("#cloud-newpass-wrap")?.classList.toggle("hidden", !recoveryOwner || recoveryOwner !== activeOwner);
    publishAuthOptions();
  }

  function getAuthOptions() {
    const supported = typeof window !== "undefined" && window.isSecureContext === true &&
      typeof window.PublicKeyCredential === "function" && typeof navigator?.credentials?.get === "function" && typeof navigator?.credentials?.create === "function";
    return { passkeysEnabled, signupsAllowed, passkeysSupported: supported, busy: !!authOperation || !!signingOut,
      busyAction: authOperation?.action || (signingOut ? "logout" : null), linkCooldownUntil, loading: authOptionsLoading,
      codeRequested: !!pendingCodeEmail, recoveryActive: !!recoveryOwner && recoveryOwner === activeOwner,
      error: authOptionsError || null };
  }

  function publishAuthOptions() {
    if (typeof CustomEvent !== "undefined" && document.dispatchEvent) document.dispatchEvent(new CustomEvent("fyg:authoptions", { detail: getAuthOptions() }));
  }

  function setAccessStatus(message, error = false) {
    const el = $("#cloud-access-status");
    if (el) { el.textContent = message; el.classList.toggle("err", error); }
  }

  function authCurrent(ticket) {
    return authOperation === ticket && ticket.c === client && ticket.version === connectionVersion &&
      ticket.owner === activeOwner && matchesClientCfg();
  }

  function authAbort() { return Object.assign(new Error("Operação de acesso cancelada."), { name: "AbortError" }); }

  function cancelAuthOperation() {
    const ticket = authOperation;
    if (!ticket) return;
    authOperation = null;
    clearTimeout(ticket.timer); ticket.controller.abort(); ticket.reject(authAbort());
    publishAuthOptions();
  }

  function beginAuthOperation(action, c) {
    if (authOperation || signingOut) return null;
    const ticket = { action, c, version: connectionVersion, owner: activeOwner, controller: new AbortController(), expectedUserId: null };
    ticket.interrupted = new Promise((_, reject) => { ticket.reject = reject; });
    // Uma cerimônia biométrica pode levar mais tempo que a requisição de e-mail.
    ticket.timer = setTimeout(() => {
      ticket.controller.abort();
      ticket.reject(Object.assign(new Error("A confirmação demorou demais. Tente novamente."), { name: "TimeoutError" }));
    }, action.startsWith("passkey-") ? 90000 : REQUEST_MS);
    authOperation = ticket;
    publishAuthOptions();
    return ticket;
  }

  function finishAuthOperation(ticket) {
    clearTimeout(ticket.timer);
    if (authOperation === ticket) { authOperation = null; publishAuthOptions(); }
  }

  // Proteja as operações de acesso também na camada HTTP, antes de o SDK
  // persistir uma sessão cuja tentativa já foi cancelada ou expirou.
  async function guardedAuthFetch(input, options) {
    const url = typeof input === "string" ? input : input?.url || "";
    let actions = null;
    if (/\/auth\/v1\/passkeys\//.test(url)) actions = ["passkey-login", "passkey-register"];
    else if (/\/auth\/v1\/token\?[^#]*\bgrant_type=password(?:&|$)/.test(url)) actions = ["password-login"];
    else if (/\/auth\/v1\/signup(?:\?|$)/.test(url)) actions = ["signup"];
    else if (/\/auth\/v1\/otp(?:\?|$)/.test(url)) actions = ["link", "code-request"];
    else if (/\/auth\/v1\/recover(?:\?|$)/.test(url)) actions = ["recovery-email"];
    else if (/\/auth\/v1\/verify(?:\?|$)/.test(url)) actions = ["code-verify"];
    else if (/\/auth\/v1\/user(?:\?|$)/.test(url) && String(options?.method).toUpperCase() === "PUT") actions = ["new-password"];
    // Renovação de sessão, leitura de usuário e callback PKCE continuam no SDK.
    if (!actions) return fetch(input, options);
    const ticket = authOperation;
    if (!ticket || !actions.includes(ticket.action) || !authCurrent(ticket)) throw authAbort();
    const response = await fetch(input, { ...options, signal: ticket.controller.signal });
    if (!authCurrent(ticket) || ticket.controller.signal.aborted) throw authAbort();
    const readJson = response.json.bind(response);
    response.json = async () => {
      const body = await readJson();
      if (!authCurrent(ticket) || ticket.controller.signal.aborted) throw authAbort();
      if (["passkey-login", "password-login", "signup", "code-verify"].includes(ticket.action) && body?.access_token && validId(body?.user?.id)) ticket.expectedUserId = body.user.id;
      return body;
    };
    return response;
  }

  async function loadAuthOptions(c, cfg, retry = false) {
    authSettingsRequest?.abort();
    const controller = new AbortController(); authSettingsRequest = controller;
    passkeysEnabled = null; signupsAllowed = null; authOptionsLoading = true; authOptionsError = ""; publishAuthOptions();
    let timer, retryDelay = retry ? 10000 : 0;
    try {
      if (typeof fetch !== "function") throw new Error("Consulta indisponível.");
      timer = setTimeout(() => controller.abort(), 10000);
      const response = await fetch(cfg.url + "/auth/v1/settings", { headers: { apikey: cfg.anonKey }, signal: controller.signal, cache: "no-store", redirect: "error" });
      if (!response.ok) {
        if (response.status === 429) retryDelay = 60000;
        else if (response.status >= 400 && response.status < 500 && response.status !== 408) retryDelay = Infinity;
        throw new Error("Consulta indisponível.");
      }
      const settings = await response.json();
      if (c !== client || authSettingsRequest !== controller || !matchesClientCfg()) return;
      passkeysEnabled = settings?.passkeys_enabled === true;
      signupsAllowed = typeof settings?.disable_signup === "boolean" ? !settings.disable_signup : null;
    } catch {
      if (c === client && authSettingsRequest === controller && matchesClientCfg()) {
        authSettingsRetryAt = Date.now() + retryDelay;
        authOptionsError = "Não foi possível verificar as opções de acesso. O login por senha e e-mail continua disponível.";
      }
    } finally {
      clearTimeout(timer);
      if (c === client && authSettingsRequest === controller) { authSettingsRequest = null; authOptionsLoading = false; publishAuthOptions(); }
    }
  }

  async function checkNewPassword(password) {
    let compromised;
    try {
      // Only a five-character prefix leaves the device. Compare the rest locally.
      const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(password));
      const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("").toUpperCase();
      const response = await fetch("https://api.pwnedpasswords.com/range/" + hash.slice(0,5), {
        credentials:"omit", referrerPolicy:"no-referrer", redirect:"error", cache:"no-store",
        headers:{"Add-Padding":"true"}, signal:AbortSignal.timeout(7000)
      });
      if (!response.ok) throw Error();
      const entries=(await response.text()).trim().split(/\r?\n/);
      if (!entries.length || !entries.every(line=>/^[A-F0-9]{35}:\d+$/i.test(line))) throw Error();
      compromised=entries.some(line=>line.slice(0,35).toUpperCase()===hash.slice(5) && Number(line.slice(36))>0);
    } catch { throw Object.assign(Error(),{code:"password_check_unavailable"}); }
    if (compromised) throw Object.assign(Error(),{code:"password_compromised"});
  }

  function authErrorMessage(error) {
    const code = error?.code || "", name = error?.name || "", raw = String(error?.message || "");
    if (code === "invalid_credentials" || /invalid login credentials/i.test(raw)) return "E-mail ou senha incorretos. Confira o e-mail da sua conta ou use “Esqueci minha senha” para redefini-la.";
    if (code === "otp_expired" || /token.*expired|expired.*token/i.test(raw)) return "Este código ou link expirou ou já foi usado. Peça um novo e use somente o e-mail mais recente.";
    if (code === "otp_disabled") return "Use o e-mail de uma conta já cadastrada. Não foi possível enviar o acesso para este e-mail.";
    if (code === "signup_disabled" || /signups not allowed/i.test(raw)) return "O cadastro de novas contas está desativado. Entre com uma conta existente ou recupere sua senha.";
    if (code === "same_password" || /should be different/i.test(raw)) return "A nova senha precisa ser diferente da senha anterior.";
    if (code === "password_compromised") return "Essa senha já apareceu em vazamentos. Escolha uma senha diferente e exclusiva para sua conta.";
    if (code === "password_check_unavailable") return "Não foi possível conferir a segurança da nova senha. Tente novamente em instantes.";
    if (code === "weak_password" || /password.*least/i.test(raw)) return "A nova senha não atende aos requisitos. Use pelo menos 8 caracteres e uma combinação mais forte.";
    if (code === "session_not_found" || name === "AuthSessionMissingError" || /invalid.*jwt|jwt.*expired/i.test(raw)) return "A sessão de recuperação expirou. Peça outro e-mail em “Esqueci minha senha” e abra o link mais recente.";
    if (code === "passkey_disabled") { passkeysEnabled = false; return "As chaves de acesso ainda não foram habilitadas neste projeto. Use e-mail e senha ou o link de acesso."; }
    if (name === "NotAllowedError" || name === "AbortError" || code === "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY" && /cancel|notallowed/i.test(error?.message || "")) return "Confirmação cancelada. Você pode tentar novamente ou usar outra forma de entrada.";
    if (name === "TimeoutError") return "A confirmação demorou demais. Tente novamente.";
    if (code === "webauthn_credential_exists") return "Este dispositivo já tem uma chave de acesso cadastrada para a conta.";
    if (code === "webauthn_credential_not_found") return "Nenhuma chave de acesso foi reconhecida. Entre com e-mail e senha e cadastre uma chave.";
    if (code === "email_not_confirmed" || code === "phone_not_confirmed" || /email not confirmed/i.test(raw)) return "Seu e-mail ainda não foi confirmado. Abra o e-mail de confirmação antes de entrar.";
    if (code === "over_email_send_rate_limit" || code === "over_request_rate_limit" || error?.status === 429) return "Muitas tentativas. Aguarde um minuto antes de pedir outro link.";
    if (/failed to fetch|network|load failed/i.test(raw) || error?.status >= 500) return "Não foi possível falar com a nuvem. Confira sua conexão e tente novamente. Seus dados locais continuam salvos.";
    return "Não foi possível concluir o acesso. Confira a conexão e tente novamente, ou entre com e-mail e senha.";
  }

  function beginEmailCooldown() {
    linkCooldownUntil = Date.now() + 60000;
    clearTimeout(authCooldownTimer);
    authCooldownTimer = setTimeout(() => { authCooldownTimer = null; publishAuthOptions(); }, 60000);
    publishAuthOptions();
  }

  async function sendEmailAccess(codeMode) {
    if (authOperation) return false;
    if (session) { setAccessStatus("Você já está conectado à sua conta."); return false; }
    const email = $("#cloud-email")?.value.trim() || "";
    if (!/^\S+@\S+\.\S+$/.test(email)) { setAccessStatus("Digite o e-mail da sua conta para receber o link.", true); return false; }
    if (Date.now() < linkCooldownUntil) { setAccessStatus("Aguarde um minuto antes de pedir outro link."); return false; }
    let ticket;
    try {
      const c = ensureClient();
      if (!c) { setAccessStatus("A conexão está indisponível. Tente novamente com internet.", true); return false; }
      ticket = beginAuthOperation(codeMode ? "code-request" : "link", c);
      if (!ticket) return false;
      pendingCodeEmail = ""; beginEmailCooldown();
      setAccessStatus(codeMode ? "Enviando o acesso por e-mail…" : "Enviando o link de acesso…");
      const result = await Promise.race([c.auth.signInWithOtp({ email, options: { shouldCreateUser: false, emailRedirectTo: AUTH_REDIRECT_URL } }), ticket.interrupted]);
      if (!authCurrent(ticket)) return false;
      if (result?.error) throw result.error;
      pendingCodeEmail = codeMode ? email : "";
      setAccessStatus(codeMode ? "Se este e-mail pertence a uma conta cadastrada, o acesso foi enviado. Digite abaixo o código exibido no e-mail mais recente." : "Se este e-mail pertence a uma conta cadastrada, você receberá um link para entrar. Confira também o spam.");
      return true;
    } catch (error) {
      if (!ticket || authCurrent(ticket)) setAccessStatus(authErrorMessage(error), true);
      return false;
    } finally { if (ticket) finishAuthOperation(ticket); }
  }

  function sendSignInLink() { return sendEmailAccess(false); }
  function sendSignInCode() { return sendEmailAccess(true); }

  async function completeSignIn(ticket, data, message) {
    if (!authCurrent(ticket) || !validId(data?.session?.user?.id)) throw new Error("Sessão não confirmada.");
    if (!session) activateSession(data.session, "SIGNED_IN", ticket);
    if (!authCurrent(ticket) || session?.user?.id !== data.session.user.id) return false;
    pendingCodeEmail = "";
    $("#cloud-code") && ($("#cloud-code").value = "");
    setAccessStatus(message);
    // O limite de 20s é para autenticação. Sincronização tem seu próprio prazo/status.
    finishAuthOperation(ticket);
    await syncNow();
    return true;
  }

  async function verifySignInCode() {
    if (authOperation) return false;
    if (session) { setAccessStatus("Você já está conectado à sua conta."); return false; }
    const email = $("#cloud-email")?.value.trim() || "", token = $("#cloud-code")?.value.trim() || "";
    if (!pendingCodeEmail || email.toLowerCase() !== pendingCodeEmail.toLowerCase()) { setAccessStatus("Peça um código para este e-mail antes de confirmar.", true); return false; }
    if (!/^\d{6,10}$/.test(token)) { setAccessStatus("Digite somente os 6 a 10 números do código recebido por e-mail.", true); return false; }
    let ticket;
    try {
      const c = ensureClient();
      if (!c) return false;
      ticket = beginAuthOperation("code-verify", c);
      if (!ticket) return false;
      setAccessStatus("Conferindo seu código…");
      const result = await Promise.race([c.auth.verifyOtp({ email: pendingCodeEmail, token, type: "email" }), ticket.interrupted]);
      if (!authCurrent(ticket)) return false;
      if (result?.error) throw result.error;
      return await completeSignIn(ticket, result?.data, "Entrada confirmada com o código de e-mail.");
    } catch (error) {
      if (!ticket || authCurrent(ticket)) setAccessStatus(authErrorMessage(error), true);
      return false;
    } finally { if (ticket) finishAuthOperation(ticket); }
  }

  async function usePasskey(register) {
    if (authOperation) return false;
    let ticket;
    try {
      const c = ensureClient(), options = getAuthOptions();
      if (!c || options.passkeysEnabled !== true) { setAccessStatus("As chaves de acesso ainda não estão disponíveis neste projeto. Use e-mail e senha ou o link de acesso.", true); return false; }
      if (!options.passkeysSupported) { setAccessStatus("Este navegador não oferece chaves de acesso. Abra o app em um navegador atualizado com HTTPS.", true); return false; }
      if (register && !session) { setAccessStatus("Entre na sua conta antes de cadastrar uma chave de acesso.", true); return false; }
      if (!register && session) { setAccessStatus("Você já está conectado à sua conta."); return false; }
      ticket = beginAuthOperation(register ? "passkey-register" : "passkey-login", c);
      if (!ticket) return false;
      setAccessStatus(register ? "Confirme no dispositivo para cadastrar sua chave de acesso…" : "Confirme a chave de acesso no dispositivo para entrar…");
      const method = register ? "registerPasskey" : "signInWithPasskey";
      const result = await Promise.race([c.auth[method]({ options: { signal: ticket.controller.signal } }), ticket.interrupted]);
      if (!authCurrent(ticket)) return false;
      if (result?.error) throw result.error;
      if (register) {
        if (!result?.data?.id) throw new Error("Cadastro não confirmado.");
        setAccessStatus("Chave de acesso cadastrada. Na próxima entrada, confirme com a biometria ou o PIN do dispositivo.");
      } else {
        return await completeSignIn(ticket, result?.data, "Entrada confirmada com sua chave de acesso.");
      }
      return true;
    } catch (error) {
      if (!ticket || authCurrent(ticket)) { setAccessStatus(authErrorMessage(error), true); publishAuthOptions(); }
      return false;
    } finally { if (ticket) finishAuthOperation(ticket); }
  }

  function signInWithPasskey() { return usePasskey(false); }
  function registerPasskey() { return usePasskey(true); }

  function ensureClient() {
    if (client && !matchesClientCfg()) resetConnection();
    if (client) return client;
    const cfg = getCfg();
    if (!cfg) return null;
    if (typeof supabase === "undefined" || typeof supabase.createClient !== "function") {
      setStatus("O serviço de login está indisponível. Reconecte-se para ver as pastas da sua conta.", "err");
      return null;
    }
    clientCfg = { url: cfg.url, anonKey: cfg.anonKey };
    client = supabase.createClient(clientCfg.url, clientCfg.anonKey, { auth: { storageKey: sessionStorageKey(clientCfg), experimental: { passkey: true } },
      ...(typeof fetch === "function" ? { global: { fetch: guardedAuthFetch } } : {}) });
    const currentClient = client;
    const { data } = client.auth.onAuthStateChange((ev, s) => {
      if (currentClient !== client) return;
      const ticket = authOperation;
      const accepted = ev === "SIGNED_IN" && ticket && ["passkey-login", "password-login", "signup", "code-verify"].includes(ticket.action) && authCurrent(ticket) && ticket.expectedUserId === s?.user?.id ? ticket : null;
      activateSession(s, ev, accepted);
      // Usuário abriu o link "esqueci minha senha" do e-mail: o app carrega já
      // autenticado em modo recuperação — só falta digitar a senha nova.
      if (ev === "PASSWORD_RECOVERY" && s?.user?.id) showNewPassUI();
    });
    authSubscription = data?.subscription;
    void loadAuthOptions(currentClient, { ...clientCfg });
    return client;
  }

  function resetConnection() {
    lastRemoteRows = null;
    cancelAuthOperation(); authSettingsRequest?.abort(); authSettingsRequest = null;
    clearTimeout(authCooldownTimer); authCooldownTimer = null; linkCooldownUntil = 0;
    passkeysEnabled = null; signupsAllowed = null; authOptionsLoading = false; authOptionsError = "";
    pendingCodeEmail = ""; recoveryOwner = "";
    for (const selector of ["#cloud-pass", "#cloud-newpass", "#cloud-code"]) if ($(selector)) $(selector).value = "";
    cancelSchedule();
    cancelRequests();
    connectionVersion++;
    authSubscription?.unsubscribe();
    authSubscription = null;
    client = null;
    clientCfg = null;
    session = null;
    activeOwner = "";
    invalidRemoteIds.clear();
    mergeConflictIds.clear();
    resetRepairState();
    lastError = "";
    authRequired = false;
    publishState();
    publishAuthOptions();
  }

  function activateSession(nextSession, event, acceptedAuth = null) {
    if (nextSession && signingOut?.client === client && nextSession.user?.id === signingOut.user) return;
    // Um evento de autenticação pode chegar antes do evento storage de outra aba.
    // Nunca atribua a sessão do cliente antigo ao novo projeto configurado.
    if (!matchesClientCfg()) { resetConnection(); refreshUI(); return; }
    const nextOwner = ownerFor(nextSession);
    const changed = nextOwner !== activeOwner;
    if (changed) {
      lastRemoteRows = null;
      if (authOperation && authOperation !== acceptedAuth) cancelAuthOperation();
      cancelSchedule(); cancelRequests(); connectionVersion++;
      retryAttempt = 0; lastError = ""; accountConflictCount = 0;
      invalidRemoteIds.clear();
      mergeConflictIds.clear();
      resetRepairState();
      pendingCodeEmail = "";
      if (recoveryOwner !== nextOwner) { recoveryOwner = ""; if ($("#cloud-newpass")) $("#cloud-newpass").value = ""; }
    }
    session = nextSession;
    activeOwner = nextOwner;
    if (acceptedAuth && authOperation === acceptedAuth) { acceptedAuth.version = connectionVersion; acceptedAuth.owner = activeOwner; }
    authRequired = false;
    if (activeOwner) {
      loadQueue(activeOwner);
      const project = clientCfg.url;
      // Também impede versões anteriores de adotarem pastas locais ao restaurar a sessão.
      ledger.projects[project] = true;
      persistMetadata();
    }
    refreshUI();
    publishState();
    if (session && isAuto() && (changed || event === "TOKEN_REFRESHED")) scheduleSync(0);
  }

  function linkUnowned(ids) {
    if (!activeOwner) return 0;
    let linked = 0;
    for (const id of ids) {
      if (!validId(id) || own(ledger.owners, id) || loadQueue(activeOwner).base[id]?.archived || !localDataset(id)) continue;
      ledger.owners[id] = activeOwner;
      markDirty(activeOwner, id, true);
      linked++;
    }
    return linked;
  }

  function linkLocalDatasets(ids) {
    if (!session) { setStatus("Entre na conta de destino antes de vincular as pastas locais.", "err"); return 0; }
    const selected = typeof ids === "string" ? [ids] : Array.isArray(ids) ? ids : localDatasets().map((ds) => ds.id);
    const count = linkUnowned(selected);
    persistMetadata(); publishState();
    if (count) renderFolders();
    if (count) scheduleSync(0);
    return count;
  }

  function showNewPassUI() {
    recoveryOwner = activeOwner;
    if (typeof showAccountSettings === "function") showAccountSettings();
    publishAuthOptions();
    const wrap = $("#cloud-newpass-wrap");
    if (!wrap) return;
    wrap.classList.remove("hidden");
    const accountPanel = document.querySelector("#home-account");
    if (accountPanel) accountPanel.open = true;
    setAccessStatus("Digite a nova senha abaixo para concluir a redefinição.");
    $("#cloud-card")?.scrollIntoView({ behavior: "smooth", block: "center" });
    setTimeout(() => $("#cloud-newpass").focus(), 300);
  }

  /* ---------- Sincronização ---------- */
  function writeLocal(datasets) {
    applyingRemote = true;
    try { Store.saveDatasets(datasets, { preserveUpdatedAt: true, origin: "remote" }); }
    finally { applyingRemote = false; }
    renderFolders();
    if (typeof Dashboard !== "undefined") Dashboard.refreshFromStore?.({ force: true });
  }

  function validRemote(row) {
    const raw = row?.data;
    if (!validId(row?.id) || !raw || raw.id !== row.id || !Array.isArray(raw.transactions)) return false;
    if (typeof sanitizeDataset === "function" && !sanitizeDataset(raw, { preserveIds: true, preserveContent: true, rejectInvalidTransactions: true })) return false;
    return typeof raw.updatedAt === "string" && Number.isFinite(Date.parse(raw.updatedAt));
  }

  function resetRepairState() {
    repairableRemoteCount = 0; repairableDateCount = 0; repairDatePreview = [];
    lastRepairCount = 0; repairing = false; repairRequest = null;
  }

  function analyzeRepair(row) {
    if (validRemote(row) || !validId(row?.id) || !row?.data || typeof row.data !== "object" || typeof CloudRepair === "undefined" || typeof CloudRepair.analyzeDataset !== "function") return null;
    const analysis = CloudRepair.analyzeDataset(clone(row.data));
    if (!analysis?.repairable || !Array.isArray(analysis.changes) || !analysis.changes.length || !validRemote({ ...row, data: analysis.dataset })) return null;
    // Defesa adicional: o helper pode alterar apenas o campo date das transações.
    const unchanged = clone(analysis.dataset);
    if (unchanged.transactions.length !== row.data.transactions.length) return null;
    unchanged.transactions.forEach((tx, index) => { tx.date = row.data.transactions[index].date; });
    if (canonical(unchanged, false) !== canonical(row.data, false)) return null;
    return analysis;
  }

  function repairPlan(row, owner, hasRemote = true) {
    if (!validId(row?.id)) return null;
    refreshLedger();
    const q = loadQueue(owner);
    mergeQueueFromDisk(owner, q);
    const knownOwner = ledger.owners[row.id], local = localDataset(row.id);
    if (own(q.deletes, row.id) || knownOwner && knownOwner !== owner || !knownOwner && local) return null;
    if (own(q.dirty, row.id) && (knownOwner !== owner || !local)) return null;
    const remoteAnalysis = hasRemote ? analyzeRepair(row) : null;
    if (hasRemote && !validRemote(row) && !remoteAnalysis) return null;
    const localRow = local ? { id: row.id, data: local, updated_at: local.updatedAt } : null;
    const localAnalysis = localRow ? analyzeRepair(localRow) : null;
    // Nunca restaurar uma cópia da nuvem por cima de alterações locais cuja
    // integridade não pôde ser comprovada pelo reparo estrito.
    if (localRow && !validRemote(localRow) && !localAnalysis) return null;
    if (!remoteAnalysis && !localAnalysis) return null;
    const changes = new Map();
    for (const change of [...(remoteAnalysis?.changes || []), ...(localAnalysis?.changes || [])]) changes.set(JSON.stringify([change.transactionId, change.before, change.after]), change);
    return { remoteAnalysis, localAnalysis, localRow, localText: canonical(local, false),
      localRevision: q.dirty[row.id]?.rev || null, knownOwner, changes: [...changes.values()] };
  }

  function repairRows(rowsById, owner) {
    const rows = new Map(rowsById);
    const q = loadQueue(owner);
    for (const id of Object.keys(q.dirty)) if (!rows.has(id) && pendingCreation(q, id)) rows.set(id, { id });
    return rows;
  }

  function sameRepairLocal(row, owner, plan) {
    refreshLedger();
    const q = loadQueue(owner);
    mergeQueueFromDisk(owner, q);
    return !own(q.deletes, row.id) && ledger.owners[row.id] === plan.knownOwner &&
      (q.dirty[row.id]?.rev || null) === plan.localRevision && canonical(localDataset(row.id), false) === plan.localText;
  }

  function classifyRemote(rowsById, owner) {
    invalidRemoteIds = new Set([...rowsById].filter(([, row]) => !validRemote(row)).map(([id]) => id));
    repairableRemoteCount = 0; repairableDateCount = 0; repairDatePreview = [];
    for (const row of repairRows(rowsById, owner).values()) {
      const plan = repairPlan(row, owner, rowsById.has(row.id));
      if (!plan) continue;
      repairableRemoteCount++; repairableDateCount += plan.changes.length;
      for (const { before, after } of plan.changes) if (repairDatePreview.length < 6 && !repairDatePreview.some((pair) => pair.before === before && pair.after === after)) repairDatePreview.push({ before, after });
    }
  }

  async function readRemoteRows(c, version, owner, poll = false) {
    const previous = poll && lastRemoteRows;
    const rows = new Map(), pageSize = 200;
    let expectedCount;
    for (;;) {
      const offset = rows.size;
      const response = await request(c.from(TABLE).select(previous ? "id,updated_at" : "id,data,updated_at", {count:"exact"})
        .eq("user_id", ownerParts(owner).userId).order("id").range(offset, offset + pageSize - 1));
      assertCurrent(c, version, owner);
      if (!Array.isArray(response.data) || !Number.isSafeInteger(response.count) || response.count < 0) {
        throw new Error("O servidor não confirmou a lista completa de pastas. Sincronize novamente.");
      }
      if (expectedCount !== undefined && response.count !== expectedCount) throw new Error("A lista de pastas mudou. Sincronize novamente.");
      expectedCount = response.count;
      for (const row of response.data) {
        if (!validId(row?.id) || rows.has(row.id)) throw new Error("A lista de pastas mudou. Sincronize novamente.");
        rows.set(row.id, row);
      }
      if (rows.size === response.count) break;
      if (!response.data.length || rows.size > response.count) throw new Error("Lista de pastas incompleta. Sincronize novamente.");
    }
    if (previous) {
      const changed = [];
      for (const [id, header] of rows) {
        const cached = previous.get(id);
        if (cached && header.updated_at && header.updated_at === cached.updated_at) rows.set(id, cached);
        else changed.push(id);
      }
      for (let i = 0; i < changed.length; i += 50) {
        const ids = changed.slice(i, i + 50);
        const result = await request(c.from(TABLE).select("id,data,updated_at").eq("user_id", ownerParts(owner).userId).in("id", ids));
        assertCurrent(c, version, owner);
        const remaining = new Set(ids);
        for (const row of result.data || []) {
          if (!remaining.delete(row.id) || row.updated_at !== rows.get(row.id).updated_at) throw new Error("Uma pasta mudou durante a leitura. A sincronização será repetida.");
          rows.set(row.id, row);
        }
        if (remaining.size) throw new Error("Uma pasta mudou durante a leitura. A sincronização será repetida.");
      }
    }
    lastRemoteRows = rows;
    return rows;
  }

  async function repairRemoteRows(rowsById, owner, c, version) {
    const repairedIds = new Set();
    for (const row of repairRows(rowsById, owner).values()) {
      assertCurrent(c, version, owner);
      const hasRemote = rowsById.has(row.id), plan = repairPlan(row, owner, hasRemote);
      if (!plan) continue;
      const digest = hasRemote ? await fingerprint(canonical(row.data, false)) : null;
      assertCurrent(c, version, owner);
      const localDigest = plan.localRow ? await fingerprint(plan.localText) : null;
      assertCurrent(c, version, owner);
      // Também recupera saves que terminaram antes de o hook dirty ser gravado.
      await rescan(owner, c, version, rowsById);
      assertCurrent(c, version, owner);
      if (!sameRepairLocal(row, owner, plan)) continue;
      // Ambos os originais são conferidos antes de qualquer mudança financeira.
      if (hasRemote) saveRepairBackup(row, plan.remoteAnalysis, digest, owner);
      if (plan.localRow) saveRepairBackup(plan.localRow, plan.localAnalysis, localDigest, owner, "local", plan.localRevision);
      assertCurrent(c, version, owner);
      if (!sameRepairLocal(row, owner, plan)) continue;
      if (plan.localAnalysis) {
        const repairedLocal = clone(plan.localAnalysis.dataset);
        repairedLocal.updatedAt = new Date(Math.max(Date.now(), Date.parse(repairedLocal.updatedAt) + 1 || 0)).toISOString();
        // Save normal: cria uma revisão pendente nova e mantém a base intacta.
        Store.saveDataset(repairedLocal, { preserveUpdatedAt: true });
        requireDurableQueue();
        plan.localText = canonical(repairedLocal, false);
        plan.localRevision = loadQueue(owner).dirty[row.id]?.rev || null;
        renderFolders();
        if (typeof Dashboard !== "undefined") Dashboard.refreshFromStore?.({ force: true });
      }
      assertCurrent(c, version, owner);
      if (!sameRepairLocal(row, owner, plan)) continue;
      if (plan.remoteAnalysis) {
        const repaired = clone(plan.remoteAnalysis.dataset);
        repaired.updatedAt = new Date(Math.max(Date.now(), Date.parse(row.data.updatedAt) + 1 || 0, Date.parse(row.updated_at) + 1 || 0)).toISOString();
        const result = await request(guardVersion(c.from(TABLE).update({ data: repaired, updated_at: repaired.updatedAt }).eq("id", row.id), row, ownerParts(owner).userId).select("id"));
        assertCurrent(c, version, owner);
        if (!Array.isArray(result.data) || result.data.length !== 1) throw new Error("A pasta mudou na nuvem durante a correção. Esta versão não foi sobrescrita; os backups e as alterações locais foram mantidos. Sincronize e revise antes de tentar novamente.");
      }
      lastRepairCount++;
      repairedIds.add(row.id);
      publishState();
    }
    return repairedIds;
  }

  function repairLegacyDates() {
    if (!session || !client) { setStatus("Entre na conta de origem antes de corrigir as datas.", "err"); return Promise.resolve(false); }
    const c = client, version = connectionVersion, owner = activeOwner;
    if (repairRequest && repairRequest.c === c && repairRequest.version === version && repairRequest.owner === owner) return repairRequest.promise;
    const ticket = { c, version, owner, promise: null };
    repairRequest = ticket; repairing = true; lastRepairCount = 0;
    ticket.promise = Promise.resolve().then(() => syncNow({ repairLegacy: true, repairContext: ticket })).finally(() => {
      if (repairRequest === ticket) { repairRequest = null; repairing = false; publishState(); }
    });
    publishState();
    return ticket.promise;
  }

  async function rescan(owner, c, version, rowsById) {
    mergeQueueFromDisk(owner, loadQueue(owner));
    for (const ds of localDatasets()) {
      if (ledger.owners[ds.id] !== owner) continue;
      const q = loadQueue(owner);
      if (!rowsById.has(ds.id) && !pendingCreation(q, ds.id)) continue;
      if (own(q.deletes, ds.id) || own(q.dirty, ds.id)) continue;
      const text = canonical(ds), digest = await fingerprint(text);
      assertCurrent(c, version, owner);
      if (canonical(localDataset(ds.id)) !== text) { markDirty(owner, ds.id); continue; }
      if (q.base[ds.id]?.digest !== digest) markDirty(owner, ds.id);
    }
    requireDurableQueue();
  }

  function preserveConflict(owner, sourceId, remote, digest) {
    const q = loadQueue(owner);
    let entry = q.conflicts.find((item) => item.sourceId === sourceId && item.digest === digest);
    if (!entry) {
      entry = { sourceId, digest, copyId: uid() };
      q.conflicts.push(entry);
      ledger.owners[entry.copyId] = owner;
      markDirty(owner, entry.copyId, true);
      // Reserva o ID antes de salvar: se o app fechar, a próxima tentativa reutiliza-o.
      requireDurableQueue();
    }
    if (!localDataset(entry.copyId)) {
      const copy = clone(remote);
      copy.id = entry.copyId;
      const suffix = " — conflito da nuvem";
      copy.name = String(remote.name || "Pasta").slice(0, 80 - suffix.length) + suffix;
      copy.updatedAt = new Date().toISOString();
      writeLocal([copy]);
    }
    return entry.copyId;
  }

  function confirmedBase(row, digest) {
    // Uma única versão por pasta e proprietário, sempre confirmada pelo servidor.
    return { listed: true, digest, version: row.updated_at, snapshot: clone(row.data) };
  }

  async function findMergeBase(base, local, remote) {
    if (!base?.digest || typeof CloudMerge === "undefined") return null;
    if (base.snapshot && validRemote({ id: remote.id, data: base.snapshot }) && await fingerprint(canonical(base.snapshot)) === base.digest) return clone(base.snapshot);
    // Instalações anteriores guardavam apenas o digest. Nunca inferimos uma
    // exclusão; só retiramos inclusões WA identificadas e exigimos prova exata.
    for (const candidate of CloudMerge.legacyCandidates(local, remote)) {
      if (await fingerprint(canonical(candidate)) === base.digest) return candidate;
    }
    return null;
  }

  function deferChangedMerge(row, owner, c, version, attempt, repairedIds) {
    if (attempt >= 3) throw new Error("Há novas alterações locais. A sincronização continuará na próxima tentativa.");
    return reconcileRow(row, owner, c, version, attempt + 1, repairedIds);
  }

  async function reconcileRow(row, owner, c, version, attempt = 0, repairedIds = null) {
    assertCurrent(c, version, owner);
    refreshLedger();
    mergeQueueFromDisk(owner, loadQueue(owner));
    if (invalidRemoteIds.has(row?.id) || !validRemote(row)) {
      invalidRemoteIds.add(row?.id);
      return;
    }
    const id = row.id, q = loadQueue(owner);
    const knownOwner = ledger.owners[id];
    let local = localDataset(id);
    const remoteText = canonical(row.data);
    if (knownOwner && knownOwner !== owner) { accountConflictCount++; return; }
    if (local && canonical(local) !== remoteText && !q.base[id] && !pendingCreation(q, id) && !own(q.deletes,id)) {
      // Mesmo ID, sem base que comprove que o conteúdo antigo veio desta conta.
      // Preserve a versão do aparelho fora da lista; a pasta visível recebe os dados do servidor.
      let copyId;
      do { copyId = uid(); } while (localDataset(copyId) || own(ledger.owners,copyId));
      writeLocal([{...clone(local), id:copyId}, clone(row.data)]);
      local = localDataset(id);
    }
    const localText = canonical(local);
    if (!knownOwner) {
      ledger.owners[id] = owner;
      requireDurableQueue();
      if (local) renderFolders(); // A nuvem confirmou uma cópia idêntica da conta.
    }
    const remoteDigest = await fingerprint(remoteText);
    const localDigest = local ? await fingerprint(localText) : null;
    assertCurrent(c, version, owner);
    refreshLedger();
    mergeQueueFromDisk(owner, loadQueue(owner));
    // Uma edição durante o hash/pull deve ser avaliada antes de gravar qualquer retorno.
    if (ledger.owners[id] !== owner || canonical(localDataset(id)) !== localText) return deferChangedMerge(row, owner, c, version, attempt, repairedIds);
    const latest = loadQueue(owner);
    if (own(latest.deletes, id)) {
      if (latest.base[id]?.digest !== remoteDigest) preserveConflict(owner, id, row.data, remoteDigest);
      latest.base[id] = confirmedBase(row, remoteDigest);
      requireDurableQueue();
      return;
    }
    if (local && latest.base[id]?.digest !== localDigest && !own(latest.dirty, id)) markDirty(owner, id);
    if (local && own(latest.dirty, id)) {
      if (localDigest === remoteDigest) {
        latest.base[id] = confirmedBase(row, remoteDigest);
        delete latest.dirty[id];
        mergeConflictIds.delete(id);
      } else if (latest.base[id]?.digest !== remoteDigest) {
        // Dados inválidos ficam para o reparo explícito, nunca para a mesclagem.
        if (!validRemote({ id, data: local })) return;
        const baseText = canonical(latest.base[id], false), dirtyRevision = latest.dirty[id].rev;
        const base = await findMergeBase(latest.base[id], local, row.data);
        let merged = base ? CloudMerge.merge(base, local, row.data) : null;
        if (!merged?.ok && repairedIds?.has(id) && typeof CloudMerge !== "undefined" && CloudMerge.onlyLocalAdditions(local, row.data)) merged = { ok: true, dataset: clone(local) };
        const mergedDigest = merged?.ok && validRemote({ id, data: merged.dataset }) ? await fingerprint(canonical(merged.dataset)) : null;
        assertCurrent(c, version, owner);
        refreshLedger(); mergeQueueFromDisk(owner, latest);
        if (ledger.owners[id] !== owner || own(latest.deletes, id) || latest.dirty[id]?.rev !== dirtyRevision || canonical(localDataset(id)) !== localText || canonical(latest.base[id], false) !== baseText) return deferChangedMerge(row, owner, c, version, attempt, repairedIds);
        if (mergedDigest) {
          requireDurableQueue();
          if (canonical(merged.dataset, false) !== canonical(local, false)) writeLocal([merged.dataset]);
          latest.base[id] = confirmedBase(row, remoteDigest);
          if (mergedDigest === remoteDigest) delete latest.dirty[id];
          else markDirty(owner, id);
          mergeConflictIds.delete(id);
        } else {
          // Guardamos ambas as versões, mas não transformamos conflito em
          // autorização para sobrescrever o remoto ou avançar sua revisão WA.
          preserveConflict(owner, id, row.data, remoteDigest);
          mergeConflictIds.add(id);
        }
      } else {
        latest.base[id] = confirmedBase(row, remoteDigest);
        mergeConflictIds.delete(id);
      }
      requireDurableQueue();
      return;
    }
    if (!local || localDigest !== remoteDigest) writeLocal([clone(row.data)]);
    latest.base[id] = confirmedBase(row, remoteDigest);
    mergeConflictIds.delete(id);
    requireDurableQueue();
  }

  function guardVersion(query, row, userId) {
    query = query.eq("user_id", userId);
    if (row.updated_at == null) return query.is("updated_at", null);
    return query.eq("updated_at", row.updated_at);
  }

  async function pushDirty(rowsById, owner, c, version, archivedIds = new Set()) {
    const userId = ownerParts(owner).userId;
    let invalidLocalCount = 0;
    // Inclui as cópias de conflito criadas durante o pull, antes de qualquer exclusão.
    for (const id of Object.keys(loadQueue(owner).dirty)) {
      assertCurrent(c, version, owner);
      if (archivedIds.has(id) || invalidRemoteIds.has(id) || mergeConflictIds.has(id) || ledger.owners[id] !== owner || own(loadQueue(owner).deletes, id)) continue;
      const observed = rowsById.get(id);
      if (observed) await reconcileRow(observed, owner, c, version);
      assertCurrent(c, version, owner);
      if (mergeConflictIds.has(id)) continue;
      const entry = loadQueue(owner).dirty[id];
      if (!entry) continue;
      if (!observed && !pendingCreation(loadQueue(owner), id)) continue;
      const saved = localDataset(id);
      if (!saved) throw new Error("Uma pasta pendente não está disponível localmente. A fila foi mantida para recuperação.");
      if (!validRemote({ id, data: saved })) {
        // Uma outra aba pode ter gravado durante o CAS de reparo. Atualize a
        // ação disponível para corrigir a origem local sem reenviar a data ruim.
        classifyRemote(rowsById, owner);
        invalidLocalCount++;
        continue;
      }
      if (observed && (saved.whatsappRevision ?? 0) !== (observed.data.whatsappRevision ?? 0)) {
        mergeConflictIds.add(id);
        continue;
      }
      const snapshot = clone(saved), text = canonical(snapshot), digest = await fingerprint(text);
      assertCurrent(c, version, owner);
      refreshLedger();
      mergeQueueFromDisk(owner, loadQueue(owner));
      if (ledger.owners[id] !== owner || own(loadQueue(owner).deletes, id)) continue;
      if (loadQueue(owner).dirty[id]?.rev !== entry.rev || canonical(localDataset(id)) !== text) continue;
      // O CAS precisa avançar até quando dois saves ocorreram no mesmo milissegundo.
      snapshot.updatedAt = new Date(Math.max(Date.now(), Date.parse(snapshot.updatedAt) + 1 || 0, Date.parse(observed?.updated_at) + 1 || 0)).toISOString();
      const row = { user_id: userId, id, data: snapshot, updated_at: snapshot.updatedAt };
      requireDurableQueue();
      const result = observed
        ? await request(guardVersion(c.from(TABLE).update({ data: snapshot, updated_at: snapshot.updatedAt }).eq("id", id), observed, userId).select("id"))
        : await request(c.from(TABLE).insert(row).select("id"));
      assertCurrent(c, version, owner);
      if (!Array.isArray(result.data) || result.data.length !== 1) throw new Error("A versão da nuvem mudou durante o envio. Suas alterações continuam na fila.");
      const latest = loadQueue(owner);
      latest.base[id] = confirmedBase(row, digest);
      if (latest.dirty[id]?.rev === entry.rev && canonical(localDataset(id)) === text) delete latest.dirty[id];
      requireDurableQueue();
    }
    return invalidLocalCount;
  }

  async function flushDeletions(rowsById, owner, c, version) {
    for (const id of Object.keys(loadQueue(owner).deletes)) {
      assertCurrent(c, version, owner);
      if (invalidRemoteIds.has(id) || ledger.owners[id] !== owner) continue;
      const entry = loadQueue(owner).deletes[id], observed = rowsById.get(id);
      if (observed) {
        await reconcileRow(observed, owner, c, version);
        // Se surgiu uma cópia de conflito ainda não enviada, retome no próximo ciclo.
        const q = loadQueue(owner);
        if (q.conflicts.some((item) => item.sourceId === id && own(q.dirty, item.copyId))) continue;
        if (q.deletes[id]?.rev !== entry.rev) continue;
        const result = await request(guardVersion(c.from(TABLE).delete().eq("id", id), observed, ownerParts(owner).userId).select("id"));
        assertCurrent(c, version, owner);
        if (!Array.isArray(result.data) || result.data.length !== 1) throw new Error("A pasta mudou na nuvem durante a exclusão. A exclusão continua pendente.");
      }
      const latest = loadQueue(owner);
      if (latest.deletes[id]?.rev === entry.rev) { delete latest.deletes[id]; delete latest.base[id]; }
      requireDurableQueue();
    }
  }

  async function retireMissingFolders(rowsById, owner, archivedIds, beforePull, c, version) {
    const q = loadQueue(owner);
    mergeQueueFromDisk(owner, q);
    // A ausência em uma leitura completa invalida o índice, sem apagar os dados da pasta.
    for (const [id, base] of Object.entries(q.base)) {
      const previous = beforePull.base[id];
      if (rowsById.has(id) || archivedIds.has(id) || own(q.deletes,id) || base.version !== previous?.version || base.digest !== previous?.digest) continue;
      // Também recupera órfãs de versões antigas: a fila pode já ter sido
      // aposentada, mas o conteúdo local e a última base confirmada sobrevivem.
      const local = localDataset(id);
      if (local && ledger.owners[id] === owner && (base.digest || own(q.dirty,id))) {
        const text = canonical(local);
        const changed = own(q.dirty,id) || (base.snapshot ? text !== canonical(base.snapshot) : await fingerprint(text) !== base.digest);
        assertCurrent(c, version, owner);
        if (canonical(localDataset(id)) !== text) throw new Error("A pasta mudou durante a recuperação. Sincronize novamente.");
        if (changed) preserveOfflineEdit(owner, id, local);
      }
      base.listed = false;
    }
    for (const id of Object.keys(q.dirty)) {
      if (!rowsById.has(id) && !archivedIds.has(id) && !pendingCreation(q,id) && q.dirty[id].rev === beforePull.dirty[id]?.rev) delete q.dirty[id];
    }
  }

  async function syncNow(options = {}) {
    const repairContext = options.repairContext;
    const freshContext = options.fresh ? options.freshContext || { c: client, version: connectionVersion, owner: activeOwner } : null;
    if (freshContext && !current(freshContext.c, freshContext.version, freshContext.owner)) return false;
    if (options.repairLegacy && (!repairContext || !current(repairContext.c, repairContext.version, repairContext.owner))) return false;
    if (!session || !client) { setStatus("Entre na sua conta para sincronizar.", "err"); return false; }
    if (options.automatic && !isAuto()) return false;
    if (isOffline()) { publishState(); return false; }
    if (syncPromise) {
      if (!options.repairLegacy && !options.fresh && syncVersion === connectionVersion) return syncPromise;
      await syncPromise;
      return syncNow(freshContext ? { ...options, freshContext } : options);
    }
    cancelSchedule();
    const c = client, version = connectionVersion, owner = activeOwner;
    const initialVisibleIds = visibleFolderIds();
    syncVersion = version;
    syncing = true;
    accountConflictCount = 0;
    mergeConflictIds.clear();
    publishState();
    syncPromise = Promise.resolve().then(async () => {
      try {
        assertCurrent(c, version, owner);
        requireDurableQueue();
        let beforePull, rowsById;
        for (let attempt = 0; ; attempt++) {
          const queue = loadQueue(owner);
          beforePull = {base:{...queue.base}, dirty:{...queue.dirty}};
          rowsById = await readRemoteRows(c, version, owner, !attempt && options.poll);
          await rescan(owner, c, version, rowsById);
          // Outra aba pode ter confirmado uma edição ou exclusão depois do
          // SELECT. Não trate a resposta antiga como uma nova alteração remota.
          const currentBase = loadQueue(owner).base;
          const ids = new Set([...Object.keys(beforePull.base), ...Object.keys(currentBase)]);
          const changed = [...ids].some(id => {
            const previous = beforePull.base[id], latest = currentBase[id];
            return previous?.version !== latest?.version || previous?.digest !== latest?.digest || previous?.listed !== latest?.listed;
          });
          if (!changed) break;
          if (attempt) throw new Error("Outra aba atualizou as pastas durante a leitura. Sincronize novamente.");
        }
        let repairedIds = null;
        // Classifique antes de aplicar qualquer retorno: uma pasta antiga inválida
        // não bloqueia as demais, mas seu ID permanece protegido contra escrita.
        classifyRemote(rowsById, owner);
        if (options.repairLegacy) {
          if (typeof CloudRepair === "undefined") throw new Error("O recurso de correção não foi carregado. Atualize o app antes de tentar novamente.");
          repairedIds = await repairRemoteRows(rowsById, owner, c, version);
          rowsById = await readRemoteRows(c, version, owner);
          classifyRemote(rowsById, owner);
        }
        for (const row of rowsById.values()) await reconcileRow(row, owner, c, version, 0, repairedIds);
        let archiveResult = { removedCount: 0, archivedIds: [], blockedIds: [] };
        if (typeof CloudArchive !== "undefined") {
          archiveResult = await CloudArchive.reconcile({
            client: c, userId: ownerParts(owner).userId, remoteRows: rowsById, request, poll: options.poll === true,
            assertCurrent: () => assertCurrent(c, version, owner),
            ownsLocal: id => { refreshLedger(); return ledger.owners[id] === owner; },
            getLocal: localDataset,
            removeLocal: id => Store.deleteDataset(id),
          });
          assertCurrent(c, version, owner);
          // A confirmação do arquivo aposenta apenas a fila desse ID. A reconciliação
          // mantém no aparelho qualquer conteúdo cuja equivalência não foi comprovada.
          const archiveQueue = loadQueue(owner);
          mergeQueueFromDisk(owner, archiveQueue);
          for (const id of archiveResult.archivedIds) {
            if (archiveResult.blockedIds.includes(id)) preserveOfflineEdit(owner, id, localDataset(id));
            archiveQueue.base[id] = { listed: false, archived: true };
            delete archiveQueue.dirty[id];
            delete archiveQueue.deletes[id];
          }
          requireDurableQueue();
          if (archiveResult.removedCount) {
            renderFolders();
            if (typeof Dashboard !== "undefined") Dashboard.refreshFromStore?.({ force: true });
          }
        }
        const archivedIds = new Set(archiveResult.archivedIds);
        await retireMissingFolders(rowsById, owner, archivedIds, beforePull, c, version);
        await rescan(owner, c, version, rowsById);
        const invalidLocalCount = await pushDirty(rowsById, owner, c, version, archivedIds);
        await flushDeletions(rowsById, owner, c, version);
        assertCurrent(c, version, owner);
        if (invalidLocalCount) throw new Error("Uma pasta local contém dados inválidos e não foi enviada. As alterações continuam salvas e pendentes. Use a correção de datas, quando disponível, ou revise a pasta antes de sincronizar.");
        if (mergeConflictIds.size) throw new Error("Há alterações simultâneas que precisam de conferência. As versões foram preservadas; a pasta original continua pendente para evitar sobrescrever dados da nuvem.");
        if (!invalidRemoteIds.size) retryAttempt = 0;
        lastError = ""; authRequired = false;
        const q = loadQueue(owner);
        if (!invalidRemoteIds.size && !Object.keys(q.dirty).length && !Object.keys(q.deletes).length) q.lastSyncedAt = new Date().toISOString();
        requireDurableQueue();
        return invalidRemoteIds.size === 0;
      } catch (e) {
        if (current(c, version, owner)) {
          lastError = String(e?.message || "A nuvem está indisponível.").slice(0, 250);
          authRequired = e?.status === 401 || e?.code === "PGRST301" || /jwt.*expired|invalid.*jwt/i.test(lastError);
        }
        return false;
      } finally {
        syncing = false;
        syncPromise = null;
        if (current(c, version, owner) && visibleFolderIds() !== initialVisibleIds) renderFolders();
        publishState();
        if (current(c, version, owner)) {
          if (lastError || invalidRemoteIds.size) retryPending();
          else if (Object.keys(loadQueue(owner).dirty).length || Object.keys(loadQueue(owner).deletes).length) scheduleSync(1500);
          if (!pushTimer) schedulePull(lastError ? Math.max(PULL_MS, RETRY_MS[Math.min(retryAttempt++, RETRY_MS.length - 1)]) : PULL_MS);
        }
      }
    });
    return syncPromise;
  }

  /* ---------- Login / conta ---------- */
  async function signInOrUp(isSignUp) {
    if (authOperation) return false;
    if (session) { setAccessStatus("Você já está conectado à sua conta."); return false; }
    if (isSignUp && signupsAllowed === false) { setAccessStatus("O cadastro de novas contas está desativado. Entre com sua conta existente.", true); return false; }
    const email = $("#cloud-email").value.trim(), pass = $("#cloud-pass").value;
    if (!/^\S+@\S+\.\S+$/.test(email)) { setAccessStatus("Digite o e-mail da sua conta.", true); return false; }
    if (!pass || isSignUp && pass.length < 8) { setAccessStatus(isSignUp ? "Crie uma senha com pelo menos 8 caracteres." : "Digite sua senha para entrar.", true); return false; }
    let ticket;
    try {
      const c = ensureClient();
      if (!c) { setAccessStatus("A conexão está indisponível. Tente novamente com internet.", true); return false; }
      ticket = beginAuthOperation(isSignUp ? "signup" : "password-login", c);
      if (!ticket) return false;
      setAccessStatus(isSignUp ? "Criando conta…" : "Conferindo e-mail e senha…");
      if (isSignUp) {
        await Promise.race([checkNewPassword(pass),ticket.interrupted]);
        if (!authCurrent(ticket)) return false;
      }
      const operation = isSignUp ? c.auth.signUp({ email, password: pass, options: { emailRedirectTo: AUTH_REDIRECT_URL } }) : c.auth.signInWithPassword({ email, password: pass });
      const result = await Promise.race([operation, ticket.interrupted]);
      if (!authCurrent(ticket)) return false;
      if (result?.error) throw result.error;
      $("#cloud-pass").value = "";
      if (isSignUp && !result?.data?.session) { setAccessStatus("Pedido de cadastro recebido. Confira o e-mail de confirmação antes de entrar."); return true; }
      return await completeSignIn(ticket, result?.data, "Entrada confirmada. Sua conta está conectada.");
    } catch (error) {
      if (!ticket || authCurrent(ticket)) setAccessStatus(authErrorMessage(error), true);
      return false;
    } finally { if (ticket) finishAuthOperation(ticket); }
  }


  async function logout() {
    if (signingOut) return;
    cancelAuthOperation(); setAccessStatus("");
    pendingCodeEmail = ""; recoveryOwner = "";
    for (const selector of ["#cloud-pass", "#cloud-newpass", "#cloud-code"]) if ($(selector)) $(selector).value = "";
    $("#cloud-newpass-wrap")?.classList.add("hidden");
    const leavingUser = session?.user?.id;
    const storageKey = sessionStorageKey(clientCfg);
    const c = client;
    const operation = signingOut = { client: c, user: leavingUser };
    cancelSchedule();
    cancelRequests();
    const version = ++connectionVersion;
    session = null;
    activeOwner = "";
    invalidRemoteIds.clear();
    mergeConflictIds.clear();
    resetRepairState();
    refreshUI();
    publishState();
    try {
      const result = await c?.auth.signOut({ scope: "local" });
      if (result?.error) throw result.error;
    } catch {
      if (c !== client || version !== connectionVersion) return;
      // O SDK mantém a sessão quando a revogação remota falha. Encerre o
      // cliente desta aba e descarte apenas os registros de autenticação.
      resetConnection();
      let localError = false;
      try {
        if (storageKey) {
          const saved = localStorage.getItem(storageKey);
          let savedUser;
          try { savedUser = saved && JSON.parse(saved)?.user?.id; } catch { /* sessão inválida também pode ser removida */ }
          if (!savedUser || savedUser === leavingUser) {
            for (const suffix of ["", "-code-verifier", "-user"]) localStorage.removeItem(storageKey + suffix);
          }
        }
      } catch { localError = true; }
      try { await c?.auth.dispose?.(); } catch { /* cliente já foi desligado do app */ }
      refreshUI();
      setAccessStatus(localError
        ? "A conta foi fechada nesta aba, mas o navegador impediu a remoção da sessão. Antes de compartilhar o aparelho, reconecte-se e tente sair novamente."
        : "Você saiu deste navegador. A nuvem não confirmou a revogação da sessão.", localError);
      return;
    } finally {
      if (signingOut === operation) signingOut = null;
      publishAuthOptions();
    }
    if (c !== client) return;
    refreshUI();
    publishState();
    toast("Nuvem desconectada.");
  }

  // "Esqueci minha senha": manda o e-mail de redefinição. O link abre o app
  // de volta (redirectTo) e o gancho PASSWORD_RECOVERY mostra o campo de nova senha.
  async function forgotPassword() {
    if (authOperation) return false;
    if (session) { setAccessStatus("Você já está conectado. Saia da conta antes de solicitar recuperação de senha."); return false; }
    const email = $("#cloud-email").value.trim();
    if (!/^\S+@\S+\.\S+$/.test(email)) { setAccessStatus("Digite o e-mail da sua conta antes de recuperar a senha.", true); return false; }
    if (Date.now() < linkCooldownUntil) { setAccessStatus("Aguarde um minuto antes de pedir outro e-mail."); return false; }
    let ticket;
    try {
      const c = ensureClient();
      if (!c) { setAccessStatus("A conexão está indisponível. Tente novamente com internet.", true); return false; }
      ticket = beginAuthOperation("recovery-email", c);
      if (!ticket) return false;
      pendingCodeEmail = ""; beginEmailCooldown(); setAccessStatus("Enviando e-mail de recuperação…");
      const result = await Promise.race([c.auth.resetPasswordForEmail(email, { redirectTo: AUTH_REDIRECT_URL }), ticket.interrupted]);
      if (!authCurrent(ticket)) return false;
      if (result?.error) throw result.error;
      setAccessStatus("Se este e-mail pertence a uma conta cadastrada, você receberá a recuperação. Abra somente o link do e-mail mais recente para criar sua nova senha.");
      return true;
    } catch (error) {
      if (!ticket || authCurrent(ticket)) setAccessStatus(authErrorMessage(error), true);
      return false;
    } finally { if (ticket) finishAuthOperation(ticket); }
  }


  async function saveNewPassword() {
    if (authOperation) return false;
    const pass = $("#cloud-newpass").value;
    if (pass.length < 8) { setAccessStatus("Crie uma nova senha com pelo menos 8 caracteres.", true); return false; }
    if (!client || !session || !recoveryOwner || recoveryOwner !== activeOwner) { setAccessStatus("Abra o link de recuperação mais recente antes de salvar uma nova senha.", true); return false; }
    let ticket;
    try {
      const c = client;
      ticket = beginAuthOperation("new-password", c);
      if (!ticket) return false;
      setAccessStatus("Salvando nova senha…");
      await Promise.race([checkNewPassword(pass),ticket.interrupted]);
      if (!authCurrent(ticket) || recoveryOwner !== activeOwner) return false;
      const result = await Promise.race([c.auth.updateUser({ password: pass }), ticket.interrupted]);
      if (!authCurrent(ticket) || recoveryOwner !== activeOwner) return false;
      if (result?.error) throw result.error;
      $("#cloud-newpass").value = ""; recoveryOwner = "";
      $("#cloud-newpass-wrap").classList.add("hidden"); refreshUI();
      setAccessStatus("Senha atualizada. Você já está conectado neste aparelho.");
      finishAuthOperation(ticket);
      await syncNow();
      return true;
    } catch (error) {
      if (!ticket || authCurrent(ticket)) setAccessStatus(authErrorMessage(error), true);
      return false;
    } finally { if (ticket) finishAuthOperation(ticket); }
  }

  /* ---------- Ganchos chamados pelo app ---------- */
  // Mudança local -> agenda um envio (debounce)
  function onLocalChange(ids, createdIds = []) {
    if (applyingRemote) return;
    refreshLedger();
    const selected = typeof ids === "string" ? [ids] : Array.isArray(ids) ? ids : localDatasets().map((ds) => ds.id);
    for (const id of selected) {
      if (!validId(id) || !localDataset(id)) continue;
      let owner = ledger.owners[id];
      // Somente a notificação de uma gravação sob a sessão atual cria um vínculo novo.
      const created = createdIds.includes(id) && !!activeOwner;
      if (!owner && created) { owner = activeOwner; ledger.owners[id] = owner; }
      if (owner && !loadQueue(owner).base[id]?.archived) markDirty(owner, id, created && owner === activeOwner);
    }
    persistMetadata();
    publishState();
    if (!syncing && activeOwner && (selected.length || typeof Store === "undefined")) scheduleSync(1500);
  }

  // O Store inclui estas escritas no mesmo commit da exclusão local. Nenhuma
  // requisição ou mutação de memória ocorre antes de o commit ser concluído.
  function prepareLocalDelete(id) {
    refreshLedger();
    const owner = ledger.owners[id];
    if (!owner || !validId(id)) return [];
    const q = clone(loadQueue(owner));
    // O evento storage de outra aba pode ainda não ter sido entregue. Preserve
    // suas exclusões antes de preparar a escrita atômica junto com o Store.
    mergeQueueFromDisk(owner, q);
    q.deletes[id] = { rev: revision(), queuedAt: new Date().toISOString() };
    delete q.dirty[id];
    return [{ key: queueKey(owner), value: JSON.stringify(q) }];
  }

  function onLocalDelete(id) {
    if (applyingRemote || !validId(id)) return;
    const owner = ledger.owners[id];
    if (!owner) { publishState(); return; }
    const q = loadQueue(owner, true);
    if (!own(q.deletes, id)) q.deletes[id] = { rev: revision(), queuedAt: new Date().toISOString() };
    delete q.dirty[id];
    persistMetadata(); publishState();
    if (!syncing && owner === activeOwner) scheduleSync(1500);
  }

  /* ---------- Configuração (URL + chave anon) ---------- */
  function showCfgSetup() {
    if (officialSite) return;
    const accountPanel = document.querySelector("#home-account");
    if (accountPanel) accountPanel.open = true;
    const cfg = getCfg();
    $("#cloud-cfg-wrap").classList.remove("hidden");
    $("#cloud-url-input").value = cfg?.url || "";
    $("#cloud-key-input").value = cfg?.anonKey || "";
    setTimeout(() => $("#cloud-url-input").focus(), 50);
  }

  /* ---------- Inicialização e eventos ---------- */
  async function init() {
    if (authCallbackError) {
      if (typeof showAccountSettings === "function") showAccountSettings();
      setAccessStatus(authCallbackError, true);
    }
    const c = ensureClient();
    const initialVersion = connectionVersion;
    refreshUI();
    if (!c) return;
    try {
      const { data, error } = await c.auth.getSession();
      if (c !== client || initialVersion !== connectionVersion) return;
      if (error && !authCallbackError) setAccessStatus(authErrorMessage(error), true);
      activateSession(data?.session || null, "INITIAL_SESSION");
      refreshUI();
      if (session && isAuto()) {
        await syncNow();
      }
    } catch (e) { console.error(e); }
  }

  document.addEventListener("DOMContentLoaded", () => {
    $("#btn-cloud-code-send")?.addEventListener("click", sendSignInCode);
    $("#btn-cloud-code-verify")?.addEventListener("click", verifySignInCode);
    $("#cloud-code")?.addEventListener("keydown", (ev) => { if (ev.key === "Enter") verifySignInCode(); });
    $("#btn-cloud-magic-link")?.addEventListener("click", sendSignInLink);
    $("#btn-cloud-passkey-login")?.addEventListener("click", signInWithPasskey);
    $("#btn-cloud-passkey-register")?.addEventListener("click", registerPasskey);
    $("#btn-cloud-signin").addEventListener("click", () => signInOrUp(false));
    $("#btn-cloud-signup").addEventListener("click", () => signInOrUp(true));
    $("#cloud-pass").addEventListener("keydown", (ev) => { if (ev.key === "Enter") signInOrUp(false); });
    $("#btn-cloud-logout").addEventListener("click", logout);
    $("#btn-cloud-sync-now").addEventListener("click", syncNow);
    $("#btn-cloud-forgot").addEventListener("click", forgotPassword);
    $("#btn-cloud-newpass-save").addEventListener("click", saveNewPassword);
    $("#cloud-newpass").addEventListener("keydown", (ev) => { if (ev.key === "Enter") saveNewPassword(); });
    $("#cloud-autosync").addEventListener("change", (ev) => {
      try { localStorage.setItem(AUTOSYNC_STORAGE, ev.target.checked ? "1" : "0"); }
      catch { setStatus("Não foi possível salvar a preferência de sincronização.", "err"); return; }
      if (ev.target.checked) scheduleSync(0);
      else { cancelSchedule(); cancelRequests(); connectionVersion++; }
      publishState();
    });

    $("#btn-cloud-setup-link").addEventListener("click", showCfgSetup);
    $("#btn-cloud-cfg-save").addEventListener("click", () => {
      if (officialSite) return;
      const url = $("#cloud-url-input").value.trim().replace(/\/+$/, "");
      const anonKey = $("#cloud-key-input").value.trim();
      if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url)) {
        toast("A URL deve ser como https://abcdefgh.supabase.co");
        return;
      }
      if (anonKey.length < 20) { toast("Cole a chave anon completa 🔑"); return; }
      localStorage.setItem(CFG_STORAGE, JSON.stringify({ url, anonKey }));
      resetConnection(); // invalida requisições e ouvintes da conexão anterior
      $("#cloud-cfg-wrap").classList.add("hidden");
      refreshUI();
      toast("Conexão configurada ✔ Agora crie sua conta ou entre.");
    });
    $("#btn-cloud-cfg-clear").addEventListener("click", () => {
      if (officialSite) return;
      localStorage.removeItem(CFG_STORAGE);
      resetConnection();
      $("#cloud-cfg-wrap").classList.add("hidden");
      refreshUI();
      toast("Configuração removida deste navegador.");
    });

    init();
  });

  function resumePending() {
    if (activeOwner && isAuto() && (getSyncState().pendingCount || lastError)) scheduleSync(0);
  }
  function refreshVisible() {
    if (isOffline() || document.visibilityState === "hidden") return;
    if (client && authOptionsError && !authSettingsRequest && !signingOut && matchesClientCfg() && Date.now() >= authSettingsRetryAt) {
      void loadAuthOptions(client, { ...clientCfg }, true);
    }
    if (activeOwner && isAuto() && !syncing) scheduleSync(0);
  }
  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("online", refreshVisible);
    window.addEventListener("focus", refreshVisible);
    window.addEventListener("offline", () => { cancelSchedule(); publishState(); });
    window.addEventListener("storage", (event) => {
      if (event.key && event.key === sessionStorageKey(getCfg())) {
        if (event.newValue === null && session && !localStorage.getItem(event.key)) {
          const oldClient = client;
          resetConnection();
          void oldClient?.auth.dispose?.();
          refreshUI();
        } else if (event.newValue && !client) {
          void init();
        }
      } else if (event.key === CFG_STORAGE) {
        if (officialSite) return;
        resetConnection(); refreshUI();
      } else if (event.key === AUTOSYNC_STORAGE) {
        if (!isAuto()) { cancelSchedule(); cancelRequests(); connectionVersion++; }
        else refreshVisible();
        publishState();
      } else if (activeOwner && event.key === queueKey(activeOwner)) {
        const before = visibleFolderIds();
        loadQueue(activeOwner, true);
        if (before !== visibleFolderIds()) renderFolders();
        publishState(); resumePending();
      } else if (event.key === OWNERS_STORAGE) {
        refreshLedger(); publishState(); renderFolders();
      } else if (activeOwner && event.key?.startsWith(repairBackupPrefix(activeOwner))) {
        publishState();
      } else if (event.key?.startsWith("fyg:ds:") && activeOwner) {
        const id = event.key.slice("fyg:ds:".length);
        if (ownsFolder(id)) {
          renderFolders();
          if (typeof Dashboard !== "undefined" && Dashboard.getImportTargetId?.() === id) Dashboard.refreshFromStore?.();
        }
        resumePending();
      }
    });
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") refreshVisible();
    else cancelPull();
  });

  // Token da sessão atual (usado pela leitura de comprovante via servidor seguro)
  function getToken() {
    return session?.access_token || null;
  }

  return { onLocalChange, onLocalDelete, getToken, getSyncState, getFolderOwner, ownsFolder, isReservedFolderId, getAuthOptions, sendSignInLink, sendSignInCode, verifySignInCode, signInWithPasskey, registerPasskey, linkLocalDatasets, prepareLocalDelete, syncNow, exportOfflineRecovery, repairLegacyDates, exportRepairBackup };
})();
