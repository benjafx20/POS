/* Interfaz del POS Librería (React 18 + htm, sin paso de compilación). */
const raiz = document.getElementById('root');
function mostrarError(msg) {
  raiz.innerHTML = '<div style="font-family:sans-serif;padding:20px;max-width:640px;margin:auto"><h2 style="color:#B00020">No se pudo mostrar la aplicación</h2><p>' +
    String(msg).replace(/</g, '&lt;') + '</p><p>Revise que el computador tenga internet (se cargan React y htm desde la red) y recargue con Ctrl + F5.</p></div>';
}
if (typeof React === 'undefined' || typeof ReactDOM === 'undefined' || typeof htm === 'undefined') {
  mostrarError('No se cargaron las librerías React/htm desde internet.');
  throw new Error('Librerías no cargadas');
}
window.addEventListener('error', (e) => mostrarError(e.message));
const { useState, useEffect, useRef } = React;
const html = htm.bind(React.createElement);
const MAX_ARCHIVOS_LISTA = 5;
/* React exige objetos en `style`; esta función convierte texto CSS ('a-b:1;c:2') a objeto. */
const S = (css) => Object.fromEntries(css.split(';').filter((r) => r.trim()).map((r) => { const [k, ...v] = r.split(':'); return [k.trim().replace(/-([a-z])/g, (_, c) => c.toUpperCase()), v.join(':').trim()]; }));

function getCookie(nombre) {
  const m = document.cookie.match('(^|;)\\s*' + nombre + '\\s*=\\s*([^;]+)');
  return m ? decodeURIComponent(m.pop()) : '';
}
const peso = (n) => '$ ' + Number(n).toLocaleString('es-CL');
const etiquetaStock = (producto) => producto.stock_pos_verified
  ? producto.stock_pos_available ? `Stock POS ${producto.stock}` : `No disponible en POS${producto.stock_pos_reason === 'inactive' ? ' (inactivo)' : ''}`
  : producto.stock > 0 ? `Stock ${producto.stock}` : 'Sin stock';

/* Llamada a la API: envía la cookie de sesión y el token CSRF; los errores traen el mensaje del servidor. */
async function api(ruta, opciones = {}) {
  const headers = { 'X-CSRFToken': getCookie('csrftoken') };
  let cuerpo = opciones.body;
  if (cuerpo && !(cuerpo instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    cuerpo = JSON.stringify(cuerpo);
  }
  const r = await fetch(ruta, { method: opciones.method || (cuerpo ? 'POST' : 'GET'), headers, body: cuerpo, credentials: 'same-origin' });
  let datos = {};
  try { datos = await r.json(); } catch (e) { /* sin cuerpo JSON */ }
  if (!r.ok) {
    const err = new Error(Array.isArray(datos.detalle) ? datos.detalle.join(' ') : (datos.detalle || 'Error ' + r.status));
    err.status = r.status;
    throw err;
  }
  return datos;
}

function Cabecera({ user, onSalir, titulo, onVentas, onAdmin }) {
  return html`<header className="cab">
    <div><small>POS LIBRERÍA</small><h1>${titulo}</h1></div>
    ${user && html`<div className="usr"><span>${user.usuario} · ${user.rol}</span>
      ${onVentas && html`<button className="link" onClick=${onVentas}>Ir a ventas</button>`}
      ${onAdmin && html`<button className="link" onClick=${onAdmin}>Administración</button>`}
      <button className="link" onClick=${onSalir}>Salir</button></div>`}
  </header>`;
}

/* ---------------------------- Inicio de sesión ---------------------------- */
function Login({ onEntro }) {
  const [usuario, setUsuario] = useState('');
  const [clave, setClave] = useState('');
  const [error, setError] = useState('');
  const [cargando, setCargando] = useState(false);
  const enviar = async (e) => {
    e.preventDefault(); setError(''); setCargando(true);
    try { await api('/api/auth/csrf/'); onEntro(await api('/api/auth/entrar/', { body: { usuario, clave } })); }
    catch (err) { setError(err.message); }
    setCargando(false);
  };
  return html`<main className="pagina">
    <h1 className="grande">POS Librería</h1><p className="sub">Cotizador de listas escolares</p>
    <form className="tarjeta" onSubmit=${enviar}>
      <label>Usuario<input value=${usuario} onInput=${(e) => setUsuario(e.target.value)} autoComplete="username" required /></label>
      <label>Contraseña<input type="password" value=${clave} onInput=${(e) => setClave(e.target.value)} autoComplete="current-password" required /></label>
      <button className="btn" disabled=${cargando}>${cargando ? 'Ingresando…' : 'INGRESAR'}</button>
      ${error && html`<p className="error">${error}</p>`}
    </form>
  </main>`;
}

/* ------------------------------ Vendedor ------------------------------ */
function Escanear({ onLista, onBuscar }) {
  const [leyendo, setLeyendo] = useState(false);
  const [error, setError] = useState('');
  const [manual, setManual] = useState(false);
  const [camaraAbierta, setCamaraAbierta] = useState(false);
  const [fotosCamara, setFotosCamara] = useState([]);
  const [texto, setTexto] = useState('');
  const input = useRef(null);
  const video = useRef(null);
  const stream = useRef(null);
  useEffect(() => {
    if (camaraAbierta && video.current && stream.current) {
      video.current.srcObject = stream.current;
      video.current.play().catch(() => setError('No se pudo iniciar la vista de la cámara.'));
    }
  }, [camaraAbierta]);
  useEffect(() => () => stream.current?.getTracks().forEach((pista) => pista.stop()), []);
  const detenerCamara = () => {
    stream.current?.getTracks().forEach((pista) => pista.stop());
    stream.current = null;
    setCamaraAbierta(false);
  };
  const analizarArchivos = async (archivos) => {
    if (!archivos.length) return;
    if (archivos.length > MAX_ARCHIVOS_LISTA) {
      setError(`Selecciona como máximo ${MAX_ARCHIVOS_LISTA} archivos por lista.`);
      return;
    }
    detenerCamara();
    setLeyendo(true); setError('');
    const fd = new FormData();
    archivos.forEach((archivo) => fd.append('archivos', archivo));
    try { onLista(await api('/api/listas/escanear/', { body: fd })); }
    catch (err) { setError(err.message); if (err.status === 503 || err.status === 422) setManual(true); }
    setLeyendo(false);
  };
  const subir = (e) => {
    const archivos = Array.from(e.target.files || []);
    analizarArchivos(archivos).finally(() => { e.target.value = ''; });
  };
  const abrirCamara = async () => {
    setError('');
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Este navegador no permite acceso a la cámara. Usa localhost o HTTPS, o sube una foto.');
      return;
    }
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      setCamaraAbierta(true);
    } catch (err) {
      setError(err.name === 'NotAllowedError'
        ? 'Permite el acceso a la cámara en el navegador y vuelve a intentarlo.'
        : 'No se pudo abrir la cámara. Revisa que esté conectada y que el sitio use localhost o HTTPS.');
    }
  };
  const tomarFoto = () => {
    if (fotosCamara.length >= MAX_ARCHIVOS_LISTA) {
      setError(`Puedes capturar como máximo ${MAX_ARCHIVOS_LISTA} fotos por lista.`);
      return;
    }
    const elemento = video.current;
    if (!elemento?.videoWidth || !elemento.videoHeight) {
      setError('La cámara todavía no está lista. Espera un momento e inténtalo otra vez.');
      return;
    }
    const lienzo = document.createElement('canvas');
    lienzo.width = elemento.videoWidth;
    lienzo.height = elemento.videoHeight;
    lienzo.getContext('2d').drawImage(elemento, 0, 0);
    lienzo.toBlob((blob) => {
      if (!blob) {
        setError('No se pudo capturar la foto. Inténtalo otra vez.');
        return;
      }
      setFotosCamara((actuales) => [...actuales, new File([blob], `lista-${actuales.length + 1}.jpg`, { type: 'image/jpeg' })]);
    }, 'image/jpeg', 0.9);
  };
  const analizarFotosCamara = () => analizarArchivos(fotosCamara);
  const descartarFotosCamara = () => setFotosCamara([]);
  const enviarManual = async () => {
    setError('');
    try {
      onLista(await api('/api/listas/manual/', { body: {
        lineas: texto.split('\n').map((x) => x.trim()).filter(Boolean),
      } }));
    }
    catch (err) { setError(err.message); }
  };
  return html`<main className="pagina">
    <h1 className="grande" style=${S('font-size:26px;margin-top:10px')}>Escanear lista</h1>
    <p className="sub">Sube o fotografía una lista. Todos los archivos que elijas juntos forman una sola cotización.</p>
    <div className="scanner-actions">
      <button className="btn sec" disabled=${leyendo} onClick=${onBuscar}>BUSCAR LISTAS GUARDADAS</button>
      ${camaraAbierta && html`<video ref=${video} className="camara video-camara" autoPlay playsInline />`}
      ${leyendo && html`<p className="aviso">Leyendo la lista…</p>`}
      <input ref=${input} type="file" accept="image/*,application/pdf,.pdf" multiple onChange=${subir} style=${S('display:none')} />
      ${camaraAbierta ? html`<div className="camera-actions">
        <button className="btn" disabled=${leyendo} onClick=${tomarFoto}>CAPTURAR FOTO</button>
        <p className="sub">${fotosCamara.length} de ${MAX_ARCHIVOS_LISTA} foto(s) capturada(s)</p>
        <button className="btn" disabled=${leyendo || !fotosCamara.length} onClick=${analizarFotosCamara}>ANALIZAR ${fotosCamara.length} FOTO(S)</button>
        <button className="btn sec" disabled=${leyendo} onClick=${detenerCamara}>CERRAR CÁMARA</button>
      </div>` : html`<button className="btn" disabled=${leyendo} onClick=${abrirCamara}>📷 FOTOGRAFIAR LISTA</button>`}
      ${!camaraAbierta && fotosCamara.length > 0 && html`<div className="camera-actions tarjeta">
        <p>${fotosCamara.length} foto(s) lista(s) para analizar.</p>
        <button className="btn" disabled=${leyendo} onClick=${analizarFotosCamara}>ANALIZAR ${fotosCamara.length} FOTO(S)</button>
        <button className="btn sec" disabled=${leyendo} onClick=${descartarFotosCamara}>DESCARTAR FOTOS</button>
      </div>`}
      <button className="btn sec" disabled=${leyendo} onClick=${() => input.current.click()}>SUBIR FOTOS Y/O PDF</button>
      <p className="sub scanner-help">Hasta 5 archivos combinados, máximo 5 MB cada uno y 12 MB en total.</p>
    </div>
    ${manual && html`<div className="tarjeta"><p className="aviso">No fue posible leer los archivos. Puede escribir los ítems de la lista como respaldo.</p><label>Un ítem por línea<textarea rows="6" placeholder="3 cuadernos college 7 mm
10 lápices grafito
1 regla 30 cm" value=${texto} onInput=${(e) => setTexto(e.target.value)} /></label>
      <button className="btn" onClick=${enviarManual}>USAR ESTA LISTA</button></div>`}
    ${error && html`<p className="error">${error}</p>`}
  </main>`;
}


const fechaCL = (iso) => new Date(iso).toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' });

function ListasGuardadas({ onVolver, onUsar }) {
  const [consulta, setConsulta] = useState('');
  const [resultados, setResultados] = useState([]);
  const [cargando, setCargando] = useState(true);
  const [usando, setUsando] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let vigente = true;
    const temporizador = setTimeout(async () => {
      setCargando(true); setError('');
      try {
        const datos = await api('/api/listas/guardadas/?q=' + encodeURIComponent(consulta.trim()));
        if (vigente) setResultados(datos.resultados);
      } catch (err) {
        if (vigente) setError(err.message);
      } finally {
        if (vigente) setCargando(false);
      }
    }, 250);
    return () => { vigente = false; clearTimeout(temporizador); };
  }, [consulta]);
  const usar = async (id) => {
    setUsando(id); setError('');
    try { onUsar(await api(`/api/listas/guardadas/${id}/usar/`, { body: {} })); }
    catch (err) { setError(err.message); setUsando(null); }
  };
  return html`<main className="pagina">
    <h1 className="grande" style=${S('font-size:26px;margin-top:10px')}>Listas guardadas</h1>
    <p className="sub">Busca por nombre, colegio, año, curso, categoría o por un artículo leído. Las listas están disponibles para todos los vendedores.</p>
    <label>Buscar listas<input value=${consulta} onInput=${(e) => setConsulta(e.target.value)} placeholder="Ej. Buen Pastor, 2026, cuaderno" /></label>
    ${cargando && html`<p className="aviso">Buscando listas…</p>`}
    ${!cargando && !error && !resultados.length && html`<p className="aviso">No se encontraron listas guardadas.</p>`}
    ${resultados.map((lista) => html`<article className="lista-guardada">
      <div>
        <h2>${lista.nombre}</h2>
        <p>${[lista.colegio, lista.anio_escolar, lista.curso, lista.categoria].filter(Boolean).join(' · ') || 'Sin clasificación'}</p>
        <small>${fechaCL(lista.creada_en)} · ${lista.lineas} líneas</small>
      </div>
      <button className="btn" disabled=${usando !== null} onClick=${() => usar(lista.lista_id)}>${usando === lista.lista_id ? 'CARGANDO…' : 'USAR ESTA LISTA'}</button>
    </article>`)}
    ${error && html`<p className="error">${error}</p>`}
    <button className="btn sec" onClick=${onVolver}>VOLVER A ESCANEAR</button>
  </main>`;
}

/* ---------------------- Lector de códigos de barras con la cámara ---------------------- */
function cargarZXing() {
  return new Promise((ok, mal) => {
    if (window.ZXing) return ok();
    const sc = document.createElement('script');
    sc.src = 'https://cdn.jsdelivr.net/npm/@zxing/library@0.21.3/umd/index.min.js';
    sc.onload = ok;
    sc.onerror = () => mal(new Error('Este navegador no permite leer códigos con la cámara. Escriba el código.'));
    document.head.appendChild(sc);
  });
}

function ScannerCodigo({ onCodigo, onCerrar }) {
  const video = useRef(null);
  const [msg, setMsg] = useState('Apunte la cámara al código de barras');
  useEffect(() => {
    let activo = true, flujo = null, temporizador = null, lector = null;
    (async () => {
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('La cámara requiere abrir la aplicación en localhost o con HTTPS.');
        flujo = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
        video.current.srcObject = flujo;
        await video.current.play();
        if ('BarcodeDetector' in window) {
          const detector = new BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'] });
          const leer = async () => {
            if (!activo) return;
            try { const r = await detector.detect(video.current); if (r.length) { activo = false; onCodigo(r[0].rawValue); return; } } catch (e) { /* sigue intentando */ }
            temporizador = setTimeout(leer, 200);
          };
          leer();
        } else {
          await cargarZXing();
          lector = new window.ZXing.BrowserMultiFormatReader();
          lector.decodeFromVideoElement(video.current, (res) => { if (res && activo) { activo = false; onCodigo(res.getText()); } });
        }
      } catch (e) { setMsg(e.message || 'No se pudo abrir la cámara.'); }
    })();
    return () => {
      activo = false; clearTimeout(temporizador);
      if (lector) { try { lector.reset(); } catch (e) { /* nada */ } }
      if (flujo) flujo.getTracks().forEach((t) => t.stop());
    };
  }, []);
  return html`<div className="scanner"><video ref=${video} playsInline muted className="scanner-video"></video>
    <p className="sub" style=${S('text-align:center;margin:8px 0')}>${msg}</p>
    <button className="link" onClick=${onCerrar}>Cancelar</button></div>`;
}

/* ---------------------- Asociar un código de barras desconocido a un producto ---------------------- */
function AsociarCodigo({ codigo, onAsociado }) {
  const [q, setQ] = useState('');
  const [res, setRes] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (q.trim().length < 2) { setRes(null); return undefined; }
    const t = setTimeout(async () => {
      setError('');
      try { setRes((await api('/api/listas/productos/?q=' + encodeURIComponent(q.trim()))).resultados); } catch (e) { setRes(null); setError(e.message); }
    }, 300);
    return () => clearTimeout(t);
  }, [q]);
  const asociar = async (p) => {
    setError('');
    try { onAsociado(await api(`/api/listas/productos/${p.id}/codigo/`, { body: { codigo } })); } catch (e) { setError(e.message); }
  };
  return html`<div className="tarjeta">
    <p className="aviso">El código <strong>${codigo}</strong> no está en el catálogo. Busque el producto por nombre y asócielo: la próxima vez se reconocerá solo.</p>
    <input placeholder="Buscar el producto por nombre" value=${q} onInput=${(e) => setQ(e.target.value)} />
    ${error && html`<p className="error">${error}</p>`}
    ${res && res.length === 0 && html`<p className="sub">No se encontraron productos con ese texto.</p>`}
    ${res && res.map((p) => html`<button className="prod" key=${p.id} onClick=${() => asociar(p)}>
      <span className="prod-n">${p.nombre}</span><span className="prod-d">Cód. barras: ${p.codigo_barras || '—'} · SKU ${p.sku}</span>
      <span className="prod-p">Asociar</span></button>`)}
  </div>`;
}

/* ---------------------- Buscador de productos (texto o código de barras) ---------------------- */
function Buscador({ titulo, onElegir, onCerrar }) {
  const [q, setQ] = useState('');
  const [res, setRes] = useState(null);
  const [cargando, setCargando] = useState(false);
  const [error, setError] = useState('');
  const [escaneando, setEscaneando] = useState(false);
  const codigoLimpio = q.replace(/\s/g, '');
  const esCodigo = /^\d{6,}$/.test(codigoLimpio);
  useEffect(() => {
    const overflowAnterior = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = overflowAnterior; };
  }, []);
  useEffect(() => {
    if (q.trim().length < 2) { setRes(null); return undefined; }
    const t = setTimeout(async () => {
      setCargando(true);
      setError('');
      try { setRes((await api('/api/listas/productos/?q=' + encodeURIComponent(q.trim()))).resultados); } catch (e) { setRes(null); setError(e.message); }
      setCargando(false);
    }, 300);
    return () => clearTimeout(t);
  }, [q]);
  return html`<div className="modal"><div className="modal-in">
    <div className="modal-cab"><strong>${titulo}</strong><button className="link" onClick=${onCerrar}>Cerrar ✕</button></div>
    <div className="buscar-fila">
      <input autoFocus placeholder="Ej.: lápiz azul, o escriba el código de barras" value=${q} onInput=${(e) => setQ(e.target.value)} />
      <button className="btn sec cam" onClick=${() => setEscaneando(true)}>📷 Código</button>
    </div>
    ${escaneando && html`<${ScannerCodigo} onCodigo=${(c) => { setEscaneando(false); setQ(c); }} onCerrar=${() => setEscaneando(false)} />`}
    ${cargando && html`<p className="sub">Buscando…</p>`}
    ${error && html`<p className="error">${error}</p>`}
    ${res && res.length === 0 && !cargando && (esCodigo ? html`<${AsociarCodigo} codigo=${codigoLimpio} onAsociado=${onElegir} />` : html`<p className="sub">No se encontraron productos con ese texto.</p>`)}
    ${res && res.map((p) => html`<button className="prod" key=${p.id} onClick=${() => onElegir(p)}>
      <span className="prod-n">${p.nombre}</span>
      <span className="prod-d">Cód. barras: ${p.codigo_barras || '—'} · SKU ${p.sku} · ${etiquetaStock(p)}</span>
      <span className="prod-p">${peso(p.precio)} <small>c/u</small></span></button>`)}
  </div></div>`;
}

/* ---------------------- Revisión de la lista analizada ---------------------- */
function Revision({ lista, onLista, onContinuar, onVolver }) {
  const [buscando, setBuscando] = useState(null);
  const [error, setError] = useState('');
  const [guardandoEdicion, setGuardandoEdicion] = useState(false);
  const [mostrarGuardado, setMostrarGuardado] = useState(false);
  const [ocultarPreguntaGuardado, setOcultarPreguntaGuardado] = useState(false);
  const [guardando, setGuardando] = useState(false);
  const colaEdicion = useRef(Promise.resolve());
  const revisionEdicion = useRef(0);
  const listaOptimista = useRef(lista);
  const listaConfirmada = useRef(lista);
  const edicionFallida = useRef(false);
  const [datosGuardado, setDatosGuardado] = useState({
    nombre: lista.nombre || '',
    colegio: lista.colegio || '',
    curso: lista.curso || '',
    anio_escolar: lista.anio_escolar || '',
    categoria: lista.categoria || '',
  });
  const editar = (cuerpo, productoElegido = null) => {
    const revision = ++revisionEdicion.current;
    setError('');
    edicionFallida.current = false;
    const omitidas = new Set(cuerpo.omitidas ?? []);
    const cambios = new Map((cuerpo.lineas ?? []).map((cambio) => [cambio.id, cambio]));
    const lineas = listaOptimista.current.lineas
      .filter((linea) => !omitidas.has(linea.id))
      .map((linea) => {
        const cambio = cambios.get(linea.id);
        if (!cambio) return linea;
        const producto = cambio.producto_id && productoElegido?.id === cambio.producto_id
          ? productoElegido
          : linea.producto;
        const cantidad = cambio.cantidad ? Number(cambio.cantidad) : linea.cantidad;
        const confirmado = Boolean(cambio.producto_id || cambio.confirmar);
        return {
          ...linea,
          producto,
          cantidad,
          subtotal: producto ? producto.precio * cantidad : 0,
          ...(confirmado ? { estado: 'CORREGIDO', fijado: true } : {}),
        };
      });
    const total = lineas.reduce((suma, linea) => suma + linea.subtotal, 0);
    const provisional = { ...listaOptimista.current, lineas, total };
    listaOptimista.current = provisional;
    if (!(cuerpo.agregados?.length)) onLista(provisional);
    setGuardandoEdicion(true);
    colaEdicion.current = colaEdicion.current.then(async () => {
      const actualizada = await api(`/api/listas/${lista.lista_id}/editar/`, { body: cuerpo });
      listaConfirmada.current = actualizada;
      if (revision === revisionEdicion.current) {
        listaOptimista.current = actualizada;
        onLista(actualizada);
        setGuardandoEdicion(false);
      }
    }).catch((e) => {
      if (revision === revisionEdicion.current) {
        edicionFallida.current = true;
        listaOptimista.current = listaConfirmada.current;
        onLista(listaConfirmada.current);
        setError(e.message);
        setGuardandoEdicion(false);
      }
    });
  };
  const continuar = async () => {
    await colaEdicion.current;
    if (!edicionFallida.current) onContinuar();
  };
  const guardar = async (event) => {
    event.preventDefault();
    setGuardando(true); setError('');
    try {
      onLista(await api(`/api/listas/${lista.lista_id}/guardar/`, { body: datosGuardado }));
      setMostrarGuardado(false);
    } catch (e) { setError(e.message); }
    setGuardando(false);
  };
  const pendientes = lista.lineas.filter((l) => !l.producto || l.estado === 'DUDOSO').length;
  const cuenta = (e) => lista.lineas.filter((l) => l.estado === e).length;
  const clase = (l) => (!l.producto ? 'no' : l.estado === 'DUDOSO' ? 'dud' : 'ok');
  const etiqueta = (l) => (!l.producto ? '✕ No encontrado' : { RECONOCIDO: '✓ Reconocido', DUDOSO: '? Dudoso', CORREGIDO: '✓ Confirmado' }[l.estado] || l.estado);
  return html`<main className="pagina">
    <button className="link" onClick=${onVolver}>‹ Escanear otra lista</button>
    <div className="resumen">${lista.lineas.length} líneas · ${cuenta('RECONOCIDO')} reconocidas · ${cuenta('DUDOSO')} dudosas · ${lista.lineas.filter((l) => !l.producto).length} sin producto</div>
    ${lista.guardada
      ? html`<p className="guardada-aviso">✓ Esta lista está guardada para volver a usarla.</p>`
      : ocultarPreguntaGuardado
        ? html`<button className="link" onClick=${() => setOcultarPreguntaGuardado(false)}>Guardar esta lista para volver a usarla</button>`
        : html`<section className="tarjeta guardar-opcional">
        <h2>¿Quieres guardar esta lista para volver a usarla?</h2>
        ${mostrarGuardado ? html`<form className="guardar-form" onSubmit=${guardar}>
          <label>Nombre de la lista<input value=${datosGuardado.nombre} maxLength="120" onInput=${(e) => setDatosGuardado({ ...datosGuardado, nombre: e.target.value })} placeholder="Opcional" /></label>
          <details><summary>Agregar datos opcionales</summary>
            <label>Colegio<input value=${datosGuardado.colegio} maxLength="120" onInput=${(e) => setDatosGuardado({ ...datosGuardado, colegio: e.target.value })} /></label>
            <label>Curso<input value=${datosGuardado.curso} maxLength="50" onInput=${(e) => setDatosGuardado({ ...datosGuardado, curso: e.target.value })} /></label>
            <label>Año escolar<input type="number" min="1900" max="2200" value=${datosGuardado.anio_escolar} onInput=${(e) => setDatosGuardado({ ...datosGuardado, anio_escolar: e.target.value })} /></label>
            <label>Categoría<input value=${datosGuardado.categoria} maxLength="80" onInput=${(e) => setDatosGuardado({ ...datosGuardado, categoria: e.target.value })} /></label>
          </details>
          <div className="guardar-acciones">
            <button className="btn" type="submit" disabled=${guardando}>${guardando ? 'GUARDANDO…' : 'GUARDAR LISTA'}</button>
            <button className="btn sec" type="button" disabled=${guardando} onClick=${() => setMostrarGuardado(false)}>CANCELAR</button>
          </div>
        </form>` : html`<div className="guardar-acciones">
          <button className="btn sec" onClick=${() => setMostrarGuardado(true)}>SÍ, GUARDAR</button>
          <button className="link" onClick=${() => setOcultarPreguntaGuardado(true)}>NO, GRACIAS</button>
        </div>`}
      </section>`}
    ${lista.lineas.map((l) => html`<div className=${'fila ' + clase(l)} key=${l.id}>
      <div className="fila-top"><span className="chip">${etiqueta(l)}</span><span className="leido">Se leyó: “${l.texto_original}”</span></div>
      ${l.producto ? html`<div className="prod-sel"><strong>${l.producto.nombre}</strong>
          <small>Cód. barras: ${l.producto.codigo_barras || '—'} · SKU ${l.producto.sku} · ${etiquetaStock(l.producto)}</small></div>
        <div className="fila-num">
          <div className="pu"><small>Precio unitario</small><strong>${peso(l.producto.precio)}</strong></div>
          <div className="cantidad"><small>Cantidad</small><span className="cant">
            <button aria-label="menos" onClick=${() => editar({ lineas: [{ id: l.id, cantidad: Math.max(1, l.cantidad - 1) }] })}>−</button><strong>${l.cantidad}</strong>
            <button aria-label="más" onClick=${() => editar({ lineas: [{ id: l.id, cantidad: l.cantidad + 1 }] })}>+</button></span></div>
          <div className="tot"><small>Total</small><strong>${peso(l.subtotal)}</strong></div></div>`
        : html`<p className="aviso">No encontramos un producto para esta línea. Búsquelo en el catálogo o quítela.</p>`}
      <div className="acc">
        ${l.producto && l.estado === 'DUDOSO' && html`<button className="btn sm" onClick=${() => editar({ lineas: [{ id: l.id, producto_id: l.producto.id, confirmar: true }] })}>✓ Sí, es este</button>`}
        <button className="btn sm sec" onClick=${() => setBuscando({ tipo: 'cambiar', id: l.id })}>${l.producto ? '⇄ Cambiar producto' : '🔍 Buscar producto'}</button>
        <button className="link" onClick=${() => editar({ omitidas: [l.id] })}>Quitar</button>
      </div></div>`)}
    <button className="btn sec" onClick=${() => setBuscando({ tipo: 'agregar' })}>＋ Agregar producto (buscar o escanear código)</button>
    ${guardandoEdicion && html`<p className="sub" role="status">Guardando cambios… puedes seguir revisando la lista.</p>`}
    ${error && html`<p className="error">${error}</p>`}
    <div className="barra"><div className="in">
      <div className="total"><span>TOTAL</span><span>${peso(lista.total)}</span></div>
      <button className="btn" disabled=${pendientes > 0 || lista.lineas.length === 0} onClick=${continuar}>VER RESUMEN DE LA COTIZACIÓN</button>
      ${pendientes > 0 && html`<p className="sub" style=${S('margin:6px 0 0;text-align:center;font-size:14px')}>Confirme o cambie las líneas dudosas o sin producto (${pendientes})</p>`}
    </div></div>
    ${buscando && html`<${Buscador} titulo=${buscando.tipo === 'agregar' ? 'Agregar producto' : 'Elegir el producto correcto'} onCerrar=${() => setBuscando(null)}
      onElegir=${(p) => { const b = buscando; setBuscando(null); if (b.tipo === 'agregar') editar({ agregados: [{ producto_id: p.id, cantidad: 1 }] }, p); else editar({ lineas: [{ id: b.id, producto_id: p.id, confirmar: true }] }, p); }} />`}
  </main>`;
}

/* ---------------------- Boleta de cotización: guarda el ticket para que la caja lo finalice ---------------------- */
function Boleta({ listaId, onVolver, onNueva }) {
  const [b, setB] = useState(null);
  const [ref, setRef] = useState('');
  const [error, setError] = useState('');
  const cargar = async (referencia) => {
    setError('');
    try { setB(await api(`/api/listas/${listaId}/boleta/`, { body: { referencia } })); } catch (e) { setError(e.message); }
  };
  useEffect(() => { cargar(''); }, []);
  if (!b) return html`<main className="pagina"><p className=${error ? 'error' : 'sub'}>${error || 'Generando la cotización…'}</p>${error && html`<button className="btn sec" onClick=${onVolver}>‹ Volver</button>`}</main>`;
  return html`<main className="pagina">
    <div className="no-print tarjeta"><label>Nombre de la cotización (opcional)
      <input placeholder="Ej.: Familia Pérez · 1° Básico" value=${ref} maxLength="80" onInput=${(e) => setRef(e.target.value)} onBlur=${() => cargar(ref)} /></label></div>
    <article className="boleta">
      <header className="b-cab">
        <div className="b-logo">POS LIBRERÍA</div>
        <div className="b-tipo">COTIZACIÓN</div>
        <div className="b-num">N° ${b.numero_ticket}</div>
        ${b.referencia && html`<div className="b-ref">${b.referencia}</div>`}
        <div className="b-meta">${fechaCL(b.fecha)} · Vendedor: ${b.vendedor}</div>
      </header>
      <table className="b-tabla"><thead><tr><th>Cant.</th><th>Descripción</th><th className="n">P. unit.</th><th className="n">Total</th></tr></thead><tbody>
        ${b.lineas.map((l, i) => html`<tr key=${i}><td>${l.cantidad}</td><td>${l.nombre}<small>${l.codigo_barras ? 'Cód. ' + l.codigo_barras : 'SKU ' + l.sku}</small></td><td className="n">${peso(l.precio_unitario)}</td><td className="n">${peso(l.subtotal)}</td></tr>`)}
      </tbody></table>
      <div className="b-tot"><div><span>Neto</span><span>${peso(b.neto)}</span></div><div><span>IVA 19 %</span><span>${peso(b.iva)}</span></div>
        <div className="b-total"><span>TOTAL</span><span>${peso(b.total)}</span></div></div>
      <footer className="b-pie">Presente el N° ${b.numero_ticket} en caja para finalizar la compra · Los precios incluyen IVA · Sujeto a disponibilidad de stock</footer>
    </article>
    ${error && html`<p className="error no-print">${error}</p>`}
    <p className="ticket-ok no-print">✓ El ticket <strong>${b.numero_ticket}</strong> quedó guardado. La caja ingresa este número para ver el resumen y finalizar la compra.</p>
    <div className="no-print acciones">
      <button className="btn sec" onClick=${() => window.print()}>🖨 Exportar PDF / Imprimir</button>
      <button className="btn" onClick=${onNueva}>NUEVA COTIZACIÓN</button>
      <button className="link" onClick=${onVolver}>‹ Volver a editar</button>
    </div>
  </main>`;
}

/* ------------------------------ Vendedor (único rol) ------------------------------ */
function Vendedor({ user, onSalir, onAdmin }) {
  const [paso, setPaso] = useState('escanear');
  const [lista, setLista] = useState(null);
  const nueva = () => { setPaso('escanear'); setLista(null); };
  const titulo = { escanear: 'Escanear lista', guardadas: 'Listas guardadas', revision: 'Revisar productos', boleta: 'Resumen de la cotización' }[paso];
  return html`<${Cabecera} user=${user} onSalir=${onSalir} onAdmin=${onAdmin} titulo=${titulo} />
    ${paso === 'escanear' && html`<${Escanear} onLista=${(l) => { setLista(l); setPaso('revision'); }} onBuscar=${() => setPaso('guardadas')} />`}
    ${paso === 'guardadas' && html`<${ListasGuardadas} onVolver=${() => setPaso('escanear')} onUsar=${(l) => { setLista(l); setPaso('revision'); }} />`}
    ${paso === 'revision' && html`<${Revision} lista=${lista} onLista=${setLista} onContinuar=${() => setPaso('boleta')} onVolver=${nueva} />`}
    ${paso === 'boleta' && html`<${Boleta} listaId=${lista.lista_id} onVolver=${() => setPaso('revision')} onNueva=${nueva} />`}`;
}

/* --------------------------------- App --------------------------------- */

/* ------------------------------ Administrador (mantención de catálogo, sinónimos y usuarios) ------------------------------ */
function Administrador({ user, onSalir, onVentas }) {
  const [users, setUsers] = useState([]);
  const [articles, setArticles] = useState([]);
  const [products, setProducts] = useState([]);
  const [synonyms, setSynonyms] = useState([]);
  const [events, setEvents] = useState([]);
  const [error, setError] = useState('');
  const [product, setProduct] = useState(null);
  const [query, setQuery] = useState('');
  const [synonymTargets, setSynonymTargets] = useState({});

  const refresh = async () => {
    const [userRows, articleRows, productRows, synonymRows, auditRows] = await Promise.all([
      api('/api/admin/users'),
      api('/api/admin/catalog/articles'),
      api(`/api/admin/products?q=${encodeURIComponent(query)}`),
      api('/api/admin/synonyms'),
      api('/api/admin/audit?page=1'),
    ]);
    setUsers(userRows.results);
    setArticles(articleRows.results);
    setProducts(productRows.results);
    setSynonyms(synonymRows.results);
    setEvents(auditRows.results);
  };
  useEffect(() => { refresh().catch((e) => setError(e.message)); }, []);

  const createUser = async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    try {
      await api('/api/admin/users', {
        method: 'POST',
        body: Object.fromEntries(data.entries()),
      });
      form.reset();
      setError('');
      await refresh();
    } catch (e) { setError(e.message); }
  };
  const toggleUser = async (item) => {
    try {
      await api(`/api/admin/users/${item.id}`, {
        method: 'PATCH',
        body: { active: !item.active },
      });
      await refresh();
    } catch (e) { setError(e.message); }
  };
  const editUser = async (item) => {
    const role = window.prompt('Rol: Administrador o Vendedor', item.role);
    if (!role) return;
    try {
      await api(`/api/admin/users/${item.id}`, { method: 'PATCH', body: { role } });
      await refresh();
    } catch (e) { setError(e.message); }
  };
  const resetPassword = async (item) => {
    const password = window.prompt(`Nueva contraseña para ${item.username} (mínimo 8; incluye mayúscula, minúscula, número y símbolo)`);
    if (password === null) return;
    const confirmation = window.prompt('Repite la contraseña');
    if (confirmation === null) return;
    try {
      await api(`/api/admin/users/${item.id}`, {
        method: 'PATCH',
        body: { password, confirm_password: confirmation },
      });
      await refresh();
    } catch (e) { setError(e.message); }
  };
  const saveLookup = async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const kind = form.dataset.kind;
    try {
      await api(`/api/admin/catalog/${kind}`, { method: 'POST', body: { nombre: data.get('nombre') } });
      form.reset();
      await refresh();
    } catch (e) { setError(e.message); }
  };
  const editLookup = async (kind, item) => {
    const nombre = window.prompt('Nombre', item.nombre);
    if (!nombre?.trim()) return;
    try {
      await api(`/api/admin/catalog/${kind}/${item.id}`, { method: 'PATCH', body: { nombre: nombre.trim() } });
      await refresh();
    } catch (e) { setError(e.message); }
  };
  const saveProduct = async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const body = {
      sku: product?.sku || form.elements.sku.value.trim(),
      nombre: form.elements.nombre.value.trim(),
      articulo_id: Number(form.elements.articulo_id.value),
      precio: Number(form.elements.precio.value),
      stock: Number(form.elements.stock.value),
      marca: form.elements.marca.value.trim(),
      codigo_barras: form.elements.codigo_barras.value.trim(),
      categoria: form.elements.categoria.value.trim(),
    };
    try {
      await api(product ? `/api/admin/products/${product.id}` : '/api/admin/products', {
        method: product ? 'PATCH' : 'POST',
        body,
      });
      setProduct(null);
      form.reset();
      await refresh();
    } catch (e) { setError(e.message); }
  };
  const approveSynonym = async (item, articleId, approved = true) => {
    try {
      await api(`/api/admin/synonyms/${item.id}`, {
        method: 'PATCH',
        body: { aprobado: approved, articulo_id: Number(articleId) },
      });
      await refresh();
    } catch (e) { setError(e.message); }
  };

  return html`<${Cabecera} user=${user} onSalir=${onSalir} onVentas=${onVentas} titulo="Administración" />
    <main className="pagina admin-cloudflare">
      ${error && html`<p className="error">${error}</p>`}
      <div className="tarjeta"><h2>Usuarios</h2>
        <form className="tarjeta" onSubmit=${createUser}>
          <label>Usuario<input name="username" required maxLength="150" /></label>
          <label>Rol<select name="role"><option>Vendedor</option><option>Administrador</option></select></label>
          <label>Contraseña inicial<input name="password" type="password" minLength="12" required /></label>
          <label>Repetir contraseña<input name="confirm_password" type="password" minLength="12" required /></label>
          <button className="btn">Crear usuario</button>
        </form>
        ${users.map((item) => html`<div className="fila" key=${item.id}>
          <span>${item.username} · ${item.role} · ${item.active ? 'Activo' : 'Inactivo'}</span>
          <button className="btn sm sec" onClick=${() => editUser(item)}>Rol</button>
          <button className="btn sm sec" onClick=${() => toggleUser(item)}>${item.active ? 'Desactivar' : 'Activar'}</button>
          <button className="btn sm sec" onClick=${() => resetPassword(item)}>Contraseña</button>
        </div>`)}
      </div>

      <div className="tarjeta"><h2>Artículos</h2>
        ${[['articles', 'Artículo', articles]].map(([kind, label, rows]) => html`<section key=${kind}>
          <form data-kind=${kind} onSubmit=${saveLookup}>
            <label>${label}<input name="nombre" required maxLength="120" /></label>
            <button className="btn sm">Agregar</button>
          </form>
          ${rows.map((item) => html`<button className="op" key=${item.id} onClick=${() => editLookup(kind, item)}>${item.nombre} · Editar</button>`)}
        </section>`)}
      </div>

      <div className="tarjeta"><h2>Productos del catálogo</h2>
        <form key=${product?.id || 'new-product'} className="tarjeta" onSubmit=${saveProduct}>
          <label>SKU<input name="sku" required maxLength="40" defaultValue=${product?.sku || ''} disabled=${Boolean(product)} /></label>
          <label>Nombre<input name="nombre" required maxLength="150" defaultValue=${product?.nombre || ''} /></label>
          <label>Artículo<select name="articulo_id" required defaultValue=${String(product?.articulo_id || '')}>
            <option value="">Selecciona artículo</option>${articles.map((item) => html`<option value=${item.id}>${item.nombre}</option>`)}
          </select></label>
          <label>Precio CLP<input name="precio" type="number" min="0" step="1" required defaultValue=${product?.precio ?? ''} /></label>
          <label>Stock local de referencia<input name="stock" type="number" min="0" step="1" required defaultValue=${product?.stock ?? ''} /></label>
          <p className="sub">El stock que se usa para vender y cotizar se consulta en el POS.</p>
          <label>Marca<input name="marca" maxLength="60" defaultValue=${product?.marca || ''} /></label>
          <label>Código de barras<input name="codigo_barras" maxLength="30" defaultValue=${product?.codigo_barras || ''} /></label>
          <label>Categoría<input name="categoria" maxLength="60" defaultValue=${product?.categoria || ''} /></label>
          <button className="btn">${product ? 'Guardar producto' : 'Crear producto'}</button>
          ${product && html`<button type="button" className="btn sec" onClick=${() => setProduct(null)}>Cancelar edición</button>`}
        </form>
        <form onSubmit=${(e) => { e.preventDefault(); refresh().catch((err) => setError(err.message)); }}>
          <label>Filtrar productos<input value=${query} onInput=${(e) => setQuery(e.target.value)} /></label>
          <button className="btn sm sec">Buscar</button>
        </form>
        ${products.map((item) => html`<button className="op" key=${item.id} onClick=${() => setProduct(item)}>
          ${item.sku} · ${item.nombre} · ${peso(item.precio)} · Stock local ${item.stock} · Editar
        </button>`)}
      </div>

      <div className="tarjeta"><h2>Sinónimos sugeridos</h2>
        ${synonyms.map((item) => html`<div className="fila" key=${item.id}>
          <span>${item.texto} · ${item.articulo} · ${item.aprobado ? 'Aprobado' : 'Pendiente'}</span>
          <select value=${synonymTargets[item.id] || item.articulo_id} onChange=${(e) => setSynonymTargets((current) => ({ ...current, [item.id]: e.target.value }))}>
            ${articles.map((article) => html`<option value=${article.id}>${article.nombre}</option>`)}
          </select>
          <button className="btn sm" onClick=${() => approveSynonym(item, synonymTargets[item.id] || item.articulo_id, true)}>${item.aprobado ? 'Guardar' : 'Aprobar'}</button>
          ${item.aprobado && html`<button className="btn sm sec" onClick=${() => approveSynonym(item, synonymTargets[item.id] || item.articulo_id, false)}>Rechazar</button>`}
        </div>`)}
        ${synonyms.length === 0 && html`<p className="sub">No hay sinónimos sugeridos.</p>`}
      </div>

      <div className="tarjeta"><h2>Auditoría reciente</h2>
        ${events.map((event) => html`<div className="fila" key=${event.id}>
          <span>${new Date(event.created_at).toLocaleString('es-CL')} · ${event.actor_username} · ${event.event_type} · ${JSON.stringify(event.details)}</span>
        </div>`)}
        ${events.length === 0 && html`<p className="sub">Sin eventos registrados.</p>`}
      </div>
    </main>`;
}

/* --------------------------------- App --------------------------------- */

/* --------------------------------- App --------------------------------- */
function App() {
  const [user, setUser] = useState(undefined);
  const [adminMode, setAdminMode] = useState(false);
  useEffect(() => { api('/api/auth/yo/').then(setUser).catch(() => setUser(null)); }, []);
  const salir = async () => { try { await api('/api/auth/csrf/'); await api('/api/auth/salir/', { body: {} }); } catch (e) { /* ya cerrada */ } setUser(null); setAdminMode(false); };
  if (user === undefined) return html`<p className="sub" style=${S('padding:20px')}>Cargando…</p>`;
  if (!user) return html`<${Login} onEntro=${setUser} />`;
  if (user.rol === 'Vendedor') return html`<${Vendedor} user=${user} onSalir=${salir} />`;
  if (user.rol === 'Administrador' && adminMode) return html`<${Administrador} user=${user} onSalir=${salir} onVentas=${() => setAdminMode(false)} />`;
  if (user.rol === 'Administrador') return html`<${Vendedor} user=${user} onSalir=${salir} onAdmin=${() => setAdminMode(true)} />`;
  return html`<${Cabecera} user=${user} onSalir=${salir} titulo="Sin acceso" /><main className="pagina"><p className="error">Esta aplicación solo tiene el rol de vendedor (y la cuenta de administración). El cobro se realiza en el POS.</p></main>`;
}

try { ReactDOM.createRoot(raiz).render(html`<${App} />`); } catch (e) { mostrarError(e.message); }
