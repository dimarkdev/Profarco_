// Capa de datos. Dos modos:
//  - PRUEBA (sin APPS_SCRIPT_URL): todo vive en este navegador (IndexedDB / localStorage).
//  - DRIVE: planogramas, fotos, relevadores y puntos de venta viven en Google Drive via Apps Script.
// Las fotos siempre pasan primero por IndexedDB (cola) y se suben cuando hay red,
// asi no se pierde nada si el relevador esta sin señal en el local.
(function () {
  const C = window.CONFIG;
  const REMOTO = !!C.APPS_SCRIPT_URL;
  const soloDigitos = (s) => String(s || '').replace(/\D/g, '');

  const DB = (() => {
    let p;
    const open = () => p || (p = new Promise((res, rej) => {
      const r = indexedDB.open('relevamiento-gondola', 2);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('planos')) d.createObjectStore('planos', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('fotos')) d.createObjectStore('fotos', { keyPath: 'id' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
    const tx = async (s, m, fn) => {
      const d = await open();
      return new Promise((res, rej) => {
        const t = d.transaction(s, m);
        const rq = fn(t.objectStore(s));
        t.oncomplete = () => res(rq && rq.result);
        t.onerror = () => rej(t.error);
        t.onabort = () => rej(t.error || new Error('No se pudo guardar en el dispositivo (¿poco espacio?)'));
      });
    };
    return {
      all: (s) => tx(s, 'readonly', (st) => st.getAll()),
      put: (s, v) => tx(s, 'readwrite', (st) => st.put(v)),
      del: (s, k) => tx(s, 'readwrite', (st) => st.delete(k)),
    };
  })();

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const blobToB64 = (blob) => new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result).split(',')[1]);
    fr.onerror = () => rej(fr.error);
    fr.readAsDataURL(blob);
  });

  // Codigo al azar que se guarda en este navegador: el servidor lo usa para contar los intentos fallidos de clave por dispositivo
  // (y no para todos juntos) y para distinguir dispositivos en la planilla de accesos. No identifica a la persona.
  function idDispositivo() {
    try {
      let d = localStorage.getItem('dev-id');
      if (!d) { d = Array.from(crypto.getRandomValues(new Uint8Array(9)), (x) => x.toString(36).padStart(2, '0')).join('').slice(0, 12); localStorage.setItem('dev-id', d); }
      return d;
    } catch (e) { return ''; }
  }
  async function post(payload) {
    // Sin cabecera Content-Type propia: queda text/plain y el navegador no hace preflight CORS.
    const r = await fetch(C.APPS_SCRIPT_URL, { method: 'POST', body: JSON.stringify({ token: C.TOKEN, dev: idDispositivo(), ...payload }) });
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || 'Error del servidor');
    return j;
  }
  async function get(action) {
    const u = new URL(C.APPS_SCRIPT_URL);
    u.searchParams.set('action', action);
    u.searchParams.set('token', C.TOKEN);
    const j = await (await fetch(u)).json();
    if (!j.ok) throw new Error(j.error || 'Error del servidor');
    return j;
  }

  // Reduce la foto (las del celular pesan 4-8 MB).
  async function comprimir(file) {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const k = Math.min(1, C.FOTO_MAX_PX / Math.max(bmp.width, bmp.height));
    const cv = document.createElement('canvas');
    cv.width = Math.round(bmp.width * k);
    cv.height = Math.round(bmp.height * k);
    cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
    return new Promise((res) => cv.toBlob(res, 'image/jpeg', C.FOTO_CALIDAD));
  }

  let subiendo = null;
  const urls = new Map();
  const urlDe = (id, blob) => { if (!urls.has(id)) urls.set(id, URL.createObjectURL(blob)); return urls.get(id); };

  // Datos de ejemplo del modo prueba (en Drive salen de las planillas "Relevadores" y "Puntos de venta").
  const PRUEBA = {
    relevadores: [{ ci: '1234567', nombre: 'Relevador de Prueba' }],   // en prueba ve todos los puntos de venta
    pdvs: [{ nombre: 'Supermercado X', cadena: 'Prueba', ciudad: 'Asunción', esperados: [{ m: 'Bauducco', t: 'Exhibidor', n: 2 }, { m: 'Bauducco', t: 'Puntera', n: 1 }, { m: 'Trident', t: 'Exhibidor', n: 1 }] }, { nombre: 'Supermercado Y', cadena: 'Prueba', ciudad: 'Luque' }],
  };

  const Store = {
    interno: false,   // true si se ingresó con la clave interna o de administración
    remoto: REMOTO,
    comprimir,
    soloDigitos,

    // ── Relevadores y puntos de venta ──
    async login(ci) {
      ci = soloDigitos(ci);
      if (!ci) throw new Error('Escribe tu número de CI');
      const NO_ENCONTRADA = 'Cédula no encontrada, verifique o reporte con soporte';
      if (REMOTO) {
        try { const j = await post({ action: 'login', ci }); return { nombre: j.nombre, pdvs: j.pdvs || [] }; }
        catch (e) { throw new Error(/no registrado/i.test(e.message) ? NO_ENCONTRADA : e.message); }
      }
      const r = PRUEBA.relevadores.find((x) => x.ci === ci);
      if (!r) throw new Error(NO_ENCONTRADA);
      return { nombre: r.nombre, pdvs: PRUEBA.pdvs };
    },
    // Lista completa de puntos de venta: solo con la clave del tablero o de administracion (el relevador recibe unicamente los suyos al ingresar).
    async puntosDeVenta(pin) {
      if (!REMOTO) return PRUEBA.pdvs;
      return (await post({ action: 'pdvs', pin })).pdvs;
    },
    // ambito 'tablero' (clave del cliente) o 'admin' (planogramas, solo nosotros).
    async verificarPin(pin, ambito, manual) {
      if (REMOTO) {
        try {
          // Datos del dispositivo para el registro de accesos del tablero (sin IP ni clave).
          let tz = ''; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (x) { /* sin dato */ }
          const j = await post({ action: 'pin', pin, ambito, ua: navigator.userAgent, tz, pant: screen.width + 'x' + screen.height, leng: navigator.language, pag: location.pathname, manual: !!manual });
          Store.interno = !!j.interno;   // clave interna o de administracion: habilita la pestaña Mapa de calor
          return true;
        } catch (e) {
          if (/(Clave|PIN) incorrect/.test(e.message)) return false;
          // Sin señal o servidor caido no es una clave mala: no se olvida la sesion ni lo ultimo que se vio.
          throw /Demasiados/.test(e.message) ? e : new Error('Sin conexión con Drive. Intenta de nuevo.');
        }
      }
      Store.interno = pin === C.ADMIN_PIN_PRUEBA;
      return pin === (ambito === 'admin' ? C.ADMIN_PIN_PRUEBA : C.TABLERO_PIN_PRUEBA) || pin === C.ADMIN_PIN_PRUEBA;
    },

    // ── Planogramas ── [{id, pdv, marca, tipo, nombre, url}]   (pdv '*' = general, vale para todos los puntos de venta)
    async planogramas() {
      if (REMOTO) {
        try {
          const j = await get('planos');
          localStorage.setItem('cache-planos', JSON.stringify(j.planos));
          return j.planos;
        } catch (e) {
          const c = localStorage.getItem('cache-planos');
          if (c) return JSON.parse(c);
          throw e;
        }
      }
      return (await DB.all('planos')).map((p) => ({ id: p.id, pdv: p.pdv, marca: p.marca, tipo: p.tipo, nombre: p.nombre, url: urlDe(p.id, p.blob) }));
    },
    async agregarPlanograma(pdv, marca, tipo, file, pin) {
      const blob = await comprimir(file);
      if (REMOTO) return post({ action: 'planograma', pin, pdv, marca, tipo, nombre: file.name, data: await blobToB64(blob) });
      if (pin !== C.ADMIN_PIN_PRUEBA) throw new Error('PIN incorrecto');
      return DB.put('planos', { id: uid(), pdv, marca, tipo, nombre: file.name, blob });
    },
    async limpiarCache(pin) { if (REMOTO) await post({ action: 'limpiarCache', pin }); },
    async borrarPlanograma(id, pin) {
      if (REMOTO) return post({ action: 'borrarPlanograma', pin, id });
      if (pin !== C.ADMIN_PIN_PRUEBA) throw new Error('PIN incorrecto');
      return DB.del('planos', id);
    },

    // ── Fotos ──  meta: {pdv, marca, tipo, ci, relevador, criterios: [ids]}
    async guardarFotos(meta, blobs) {
      for (const b of blobs) {
        await DB.put('fotos', { id: uid(), ...meta, ts: Date.now(), blob: b.comprimida ? b : await comprimir(b), subida: false });
      }
      // Se guarda en el telefono al instante y la subida a Drive sigue por detras: la pantalla no espera al servidor.
      Store.sincronizar().then(() => window.dispatchEvent(new Event('sync')));
      return { guardadas: blobs.length };
    },
    // Justificacion de espacios no relevados (sin foto). meta: {pdv, marca, tipo, ci, relevador, texto}
    async guardarNota(meta) {
      await DB.put('fotos', { id: uid(), kind: 'nota', ...meta, ts: Date.now(), subida: false });
      Store.sincronizar().then(() => window.dispatchEvent(new Event('sync')));
      return { guardadas: 1 };
    },
    async fotosLocales() {
      return (await DB.all('fotos')).filter((f) => f.kind !== 'nota').map((f) => ({ ...f, url: urlDe(f.id, f.blob), thumb: urlDe(f.id, f.blob) }));
    },
    async pendientes() { return REMOTO ? (await DB.all('fotos')).filter((f) => !f.subida).length : 0; },

    // Sube la cola a Drive; las subidas ok se borran del dispositivo.
    // Una sola subida a la vez: si dos disparos (guardar, volver la red, abrir la app) corren juntos, se duplicarian filas.
    sincronizar() {
      if (!REMOTO || !navigator.onLine) return Promise.resolve({ subidas: 0, pendientes: 0 });
      if (subiendo) return subiendo;
      subiendo = (async () => {
        let subidas = 0;
        const envia = (payload) => post(payload).catch(() => post(payload));   // un reintento por si el script tarda o la señal parpadea
        let fallo = false;
        // Se vuelve a revisar la cola hasta vaciarla: lo que se guarda mientras se sube (por ejemplo una justificacion) tambien sale.
        for (let ronda = 0; ronda < 6 && !fallo; ronda++) {
          const cola = (await DB.all('fotos')).filter((x) => !x.subida);
          if (!cola.length) break;
          for (const f of cola) {
          try {
            await envia(f.kind === 'nota'
              ? { action: 'nota', cid: f.id, pdv: f.pdv, marca: f.marca, tipo: f.tipo, ci: f.ci, relevador: f.relevador, texto: f.texto, ts: f.ts }
              : { action: 'foto', cid: f.id, pdv: f.pdv, marca: f.marca, tipo: f.tipo, ci: f.ci, relevador: f.relevador,
                  criterios: f.criterios, ts: f.ts, nombre: `${f.ts}_${f.id}.jpg`, data: await blobToB64(f.blob) });
            await DB.del('fotos', f.id);
            subidas++;
          } catch (e) { console.warn('No se pudo subir', f.id, e); fallo = true; break; }
          }
        }
        return { subidas, pendientes: (await DB.all('fotos')).filter((x) => !x.subida).length };
      })().finally(() => { subiendo = null; });
      return subiendo;
    },

    // Todas las fotos para el tablero: las de Drive (requiere la clave) + las que siguen en cola.
    async todasLasFotos(pin) {
      const locales = await Store.fotosLocales();
      if (!REMOTO) { Store.notas = (await DB.all('fotos')).filter((f) => f.kind === 'nota'); return locales; }
      const j = await post({ action: 'fotos', pin });
      Store.notas = [...(j.notas || []), ...(await DB.all('fotos')).filter((f) => f.kind === 'nota').map((f) => ({ ts: f.ts, relevador: f.relevador, pdv: f.pdv, marca: f.marca, tipo: f.tipo, texto: f.texto }))];
      return [...j.fotos, ...locales.map((f) => ({ ...f, pendiente: true }))];
    },
  };

  window.Store = Store;
  window.addEventListener('online', () => Store.sincronizar().then(() => window.dispatchEvent(new Event('sync'))));
})();
