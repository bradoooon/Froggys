require('dotenv').config();
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { GoogleGenerativeAI } = require('@google/generative-ai');

//midleware
const app = express();
app.use(express.json());
app.use(express.static('public'));

//API de Groq (para transcipciones)
const Groq   = require('groq-sdk');
const multer = require('multer');
const fs     = require('fs');
const path   = require('path');
const groq    = new Groq({ apiKey: process.env.GROQ_API_KEY });
const storage = multer.diskStorage({destination: 'uploads/', filename: (req, file, cb) => {cb(null, `audio-${Date.now()}.webm`);}});
const upload = multer({ storage });

// 1. Inicializar Conexiones (Supabase y Gemini)
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// ==========================================
// RUTA 1: Obtener el Inventario Actual
// ==========================================
app.get('/api/productos', async (req, res) => {
    try {
        // Pedimos todos los productos ordenados por ID
        const { data, error } = await supabase.from('productos').select('*').order('id');
        if (error) throw error;
        
        res.json(data);
    } catch (error) {
        console.error("Error obteniendo productos:", error);
        res.status(500).json({ error: error.message });
    }
});

// ==========================================
// RUTA 2: Procesar la voz con lógica local (CORREGIDA)
// ==========================================
app.post('/api/procesar-inventario', async (req, res) => {
    const { texto } = req.body;

    try {
        // ── 1. Detectar acción ──────────────────────────────
        const textoLower = texto.toLowerCase();
        let accion = null;

        if (/vend[íi]|vendi|vendido|venta/.test(textoLower))   accion = 'venta';
        if (/compr[eé]|compre|compra|surt[íi]/.test(textoLower)) accion = 'compra';

        if (!accion) {
            return res.status(400).json({ error: 'No entendí si fue venta o compra.' });
        }

        // ── 2. Detectar cantidad ────────────────────────────
        const numWords = {
            'un': 1, 'uno': 1, 'una': 1, 'dos': 2, 'tres': 3,
            'cuatro': 4, 'cinco': 5, 'seis': 6, 'siete': 7,
            'ocho': 8, 'nueve': 9, 'diez': 10, 'veinte': 20
        };

        let cantidad = null;

        const digitMatch = textoLower.match(/\b(\d+)\b/);
        if (digitMatch) {
            cantidad = parseInt(digitMatch[1]);
        } else {
            for (const [word, val] of Object.entries(numWords)) {
                if (textoLower.includes(word)) { cantidad = val; break; }
            }
        }

        if (!cantidad || cantidad <= 0) {
            return res.status(400).json({ error: 'No detecté la cantidad.' });
        }

        // ── 3. Detectar producto ────────────────────────────
        const { data: productos, error: prodListErr } = await supabase
            .from('productos')
            .select('*');

        if (prodListErr) throw prodListErr;

        const encontrado = productos.find(p =>
            textoLower.includes(p.nombre.toLowerCase())
        );

        if (!encontrado) {
            return res.status(400).json({
                error: `No reconocí el producto. Sabores válidos: ${productos.map(p => p.nombre).join(', ')}`
            });
        }

        // ── 4. Actualizar stock en la tabla productos ───────
        let nuevoStock = encontrado.stock;
        if (accion === 'venta')  nuevoStock -= cantidad;
        if (accion === 'compra') nuevoStock += cantidad;

        if (nuevoStock < 0) {
            return res.status(400).json({
                error: `Stock insuficiente. Solo hay ${encontrado.stock} unidades de ${encontrado.nombre}.`
            });
        }

        const { error: errUpdate } = await supabase
            .from('productos')
            .update({ stock: nuevoStock })
            .eq('id', encontrado.id);

        if (errUpdate) throw errUpdate;

        // ── 5. REGISTRAR MOVIMIENTOS EN HISTORIAL (¡BLOQUE CRÍTICO!) ──
        if (accion === 'venta') {
            const ingreso = cantidad * encontrado.precio_venta;
            const { error: errVenta } = await supabase.from('ventas').insert([{
                producto_id: encontrado.id,
                cantidad: cantidad,
                ingreso_total: ingreso
            }]);
            if (errVenta) throw errVenta; 
        } 
        else if (accion === 'compra') {
            const costo = cantidad * encontrado.precio_compra;
            const { error: errCompra } = await supabase.from('compras').insert([{
                producto_id: encontrado.id,
                cantidad: cantidad,
                costo_total: costo
            }]);
            if (errCompra) throw errCompra;
        }

        // ── 6. Responder al frontend ────────────────────────
        res.json({
            success: true,
            message: `Registré la ${accion} de ${cantidad} bolis de ${encontrado.nombre}. Stock actualizado a ${nuevoStock}.`
        });

    } catch (error) {
        console.error('Error en el proceso:', error);
        res.status(500).json({ error: 'Ocurrió un error al procesar la transacción.' });
    }
});

// ==========================================
// RUTA 3: Transcribir audio con Groq Whisper
// ==========================================
app.post('/api/transcribir', upload.single('audio'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No se recibió audio.' });

    try {
        console.log('Archivo recibido:', req.file.path); // para verificar en terminal

        const transcription = await groq.audio.transcriptions.create({
            file:     fs.createReadStream(req.file.path),
            model:    'whisper-large-v3-turbo',
            language: 'es',
            prompt:   'Vendí, compré, bolis, limón, tamarindo, mango, fresa, coco, picafresa, bubulubu',
        });

        fs.unlink(req.file.path, () => {});
        console.log('Transcripción:', transcription.text); // para verificar en terminal

        res.json({ texto: transcription.text });

    } catch (error) {
        console.error('Error Groq detallado:', error.message); // ver el error exacto
        fs.unlink(req.file.path, () => {});
        res.status(500).json({ error: 'Error al transcribir.' });
    }
});

// ==========================================
// RUTA 4: Obtener el Historial Reciente
// ==========================================
app.get('/api/historial', async (req, res) => {
    try {
        // 1. Traer las últimas 5 ventas con el nombre del producto
        const { data: ventas, error: errVentas } = await supabase
            .from('ventas')
            .select('cantidad, ingreso_total, fecha, productos(nombre)')
            .order('fecha', { ascending: false })
            .limit(5);
        if (errVentas) throw errVentas;

        // 2. Traer las últimas 5 compras
        const { data: compras, error: errCompras } = await supabase
            .from('compras')
            .select('cantidad, costo_total, fecha, productos(nombre)')
            .order('fecha', { ascending: false })
            .limit(5);
        if (errCompras) throw errCompras;

        // 3. Darles un formato uniforme a ambos
        const historial = [];
        ventas.forEach(v => {
            historial.push({
                tipo: 'venta',
                texto: `Vendí ${v.cantidad} bolis de ${v.productos.nombre}`,
                // Convertimos explícitamente a número por si Postgres lo manda como String
                monto: parseFloat(v.ingreso_total), 
                fecha: new Date(v.fecha)
            });
        });
        
        compras.forEach(c => {
            historial.push({
                tipo: 'compra',
                texto: `Compré ${c.cantidad} bolis de ${c.productos.nombre}`,
                // Convertimos explícitamente a número
                monto: parseFloat(c.costo_total), 
                fecha: new Date(c.fecha)
            });
        });

        // 4. Ordenar todo junto por fecha más reciente
        historial.sort((a, b) => b.fecha - a.fecha);

        // 5. Devolver solo los 6 movimientos más recientes
        res.json(historial.slice(0, 6));

    } catch (error) {
        console.error("Error obteniendo historial:", error);
        res.status(500).json({ error: 'Error al cargar el historial' });
    }
});

// ==========================================
// RUTA 5: Métricas del Dashboard en Tiempo Real (CON GRÁFICAS)
// ==========================================
app.get('/api/dashboard', async (req, res) => {
    try {
        // 1. Fechas clave: Inicio de hoy y hace 7 días
        const hoy = new Date();
        const inicioHoy = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate());
        
        const hace7Dias = new Date(inicioHoy);
        hace7Dias.setDate(hace7Dias.getDate() - 6);

        // 2. Traer TODAS las ventas de los últimos 7 días
        const { data: ventas, error: errVentas } = await supabase
            .from('ventas')
            .select('cantidad, ingreso_total, fecha, productos(precio_compra, precio_venta, nombre)')
            .gte('fecha', hace7Dias.toISOString());

        if (errVentas) throw errVentas;

        // 3. Traer los productos con stock bajo (<= 5)
        const { data: productosCriticos, error: errStock } = await supabase
            .from('productos')
            .select('id')
            .lte('stock', 5);

        if (errStock) throw errStock;

        // --- PROCESAMIENTO DE KPIS (HOY VS AYER) ---
        let totalIngresosHoy = 0;
        let totalGananciaNetaHoy = 0;
        let totalIngresosAyer = 0;
        let totalGananciaNetaAyer = 0;
        
        // 1. Filtrar las ventas de hoy y de ayer
        const inicioAyer = new Date(inicioHoy);
        inicioAyer.setDate(inicioAyer.getDate() - 1);

        const ventasHoy = ventas.filter(v => new Date(v.fecha) >= inicioHoy);
        const ventasAyer = ventas.filter(v => {
            const fecha = new Date(v.fecha);
            return fecha >= inicioAyer && fecha < inicioHoy;
        });

        const transaccionesHoy = ventasHoy.length;

        // 2. Sumar lo de Hoy
        ventasHoy.forEach(v => {
            const ingreso = parseFloat(v.ingreso_total);
            totalIngresosHoy += ingreso;
            const costoInversion = v.cantidad * parseFloat(v.productos.precio_compra);
            totalGananciaNetaHoy += (ingreso - costoInversion);
        });

        // 3. Sumar lo de Ayer
        ventasAyer.forEach(v => {
            const ingreso = parseFloat(v.ingreso_total);
            totalIngresosAyer += ingreso;
            const costoInversion = v.cantidad * parseFloat(v.productos.precio_compra);
            totalGananciaNetaAyer += (ingreso - costoInversion);
        });

        // 4. Calcular el porcentaje de crecimiento (Delta)
        const calcularDelta = (hoy, ayer) => {
            if (ayer === 0 && hoy === 0) return 0; // Sin ventas ambos días
            if (ayer === 0) return 100; // Crecimiento "infinito" si ayer fue 0 y hoy hay ventas
            return ((hoy - ayer) / ayer) * 100;
        };

        const deltaVentas = calcularDelta(totalIngresosHoy, totalIngresosAyer);
        const deltaGanancias = calcularDelta(totalGananciaNetaHoy, totalGananciaNetaAyer);

        // --- PROCESAMIENTO PARA GRÁFICAS (7 DÍAS) ---
        // A) Gráfica Lineal: Ingresos agrupados por día
        const diasSemana = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
        const ingresos7D = { labels: [], data: [] };
        const mapaIngresosDia = {};

        // Inicializar los últimos 7 días en 0
        for(let i = 6; i >= 0; i--) {
            const d = new Date(inicioHoy);
            d.setDate(d.getDate() - i);
            const fechaCorta = d.toISOString().split('T')[0];
            mapaIngresosDia[fechaCorta] = 0;
            ingresos7D.labels.push(diasSemana[d.getDay()]);
        }

        // Sumar ingresos día por día
        ventas.forEach(v => {
            const fechaCorta = v.fecha.split('T')[0];
            if (mapaIngresosDia[fechaCorta] !== undefined) {
                mapaIngresosDia[fechaCorta] += parseFloat(v.ingreso_total);
            }
        });
        ingresos7D.data = Object.values(mapaIngresosDia);

        // B) Gráfica de Barras: Top 5 Productos más vendidos
        const mapaProductos = {};
        ventas.forEach(v => {
            const nombre = v.productos.nombre;
            mapaProductos[nombre] = (mapaProductos[nombre] || 0) + v.cantidad;
        });
        
        // Ordenar de mayor a menor y agarrar los primeros 5
        const topProductosArr = Object.entries(mapaProductos)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5);

        const topProductos = {
            labels: topProductosArr.map(p => p[0]),
            data: topProductosArr.map(p => p[1])
        };

        // --- VENTAS RECIENTES PARA LA TABLA ---
        const ventasRecientes = [...ventas]
            .sort((a, b) => new Date(b.fecha) - new Date(a.fecha))
            .slice(0, 5)
            .map(v => ({
                producto: v.productos.nombre,
                cantidad: v.cantidad,
                ingreso_total: parseFloat(v.ingreso_total),
                fecha: v.fecha
            }));

        // 4. Enviar estructura lista para pintar en la UI
        res.json({
            kpis: {
                ventasHoy: totalIngresosHoy,
                gananciaNeta: totalGananciaNetaHoy,
                transacciones: transaccionesHoy,
                stockBajo: productosCriticos.length,
                deltaVentas: deltaVentas,
                deltaGanancias: deltaGanancias
            },
            graficas: {
                ingresos7D,
                topProductos
            },
            ventasRecientes
        });

    } catch (error) {
        console.error("Error cargando analíticas:", error);
        res.status(500).json({ error: "No se pudieron calcular las métricas." });
    }
});

// ==========================================
// RUTA 5: Métricas del Dashboard en Tiempo Real (CON GRÁFICAS)
// ==========================================
app.get('/api/historial-completo', async (req, res) => {
    const { mes } = req.query; // "2026-05"
    const desde = `${mes}-01`;
    const hasta = `${mes}-31`;

    const { data, error } = await supabase
        .from('ventas')
        .select('*, productos(nombre, precio_compra)')
        .gte('fecha', desde)
        .lte('fecha', hasta)
        .order('fecha', { ascending: false });

    if (error) return res.status(500).json({ error: error.message });

    const result = data.map(v => ({
        fecha:       v.fecha.split('T')[0],
        tipo:        'venta',
        producto:    v.productos.nombre,
        cantidad:    v.cantidad,
        precio_unit: v.ingreso_total / v.cantidad,
        total:       v.ingreso_total,
    }));

    res.json(result);
});

// ==========================================
// RUTA 6: Historial Mensual Completo
// ==========================================
app.get('/api/historial-completo', async (req, res) => {
    const { mes } = req.query; // Recibe algo como "2026-05"

    if (!mes) {
        return res.status(400).json({ error: 'Falta especificar el parámetro de mes.' });
    }

    try {
        // 1. Calcular el primer y último momento del mes seleccionado
        const [anio, mesNum] = mes.split('-').map(Number);
        
        // Primer día del mes a las 00:00:00
        const fechaInicio = new Date(anio, mesNum - 1, 1);
        // Primer día del SIGUIENTE mes a las 00:00:00 (para usar menor estricto <)
        const fechaFin = new Date(anio, mesNum, 1);

        // 2. Consultar ventas de ese rango de fechas
        const { data: ventas, error: errVentas } = await supabase
            .from('ventas')
            .select('cantidad, ingreso_total, fecha, productos(nombre, precio_venta)')
            .gte('fecha', fechaInicio.toISOString())
            .lt('fecha', fechaFin.toISOString());

        if (errVentas) throw errVentas;

        // 3. Consultar compras de ese rango de fechas
        const { data: compras, error: errCompras } = await supabase
            .from('compras')
            .select('cantidad, costo_total, fecha, productos(nombre, precio_compra)')
            .gte('fecha', fechaInicio.toISOString())
            .lt('fecha', fechaFin.toISOString());

        if (errCompras) throw errCompras;

        // 4. Formatear y unificar ambos flujos de datos
        const historialCompleto = [];

        ventas.forEach(v => {
            historialCompleto.push({
                fecha: v.fecha, // Pasamos el ISO directo para procesar la hora exacta en el front
                tipo: 'venta',
                producto: v.productos.nombre,
                cantidad: v.cantidad,
                precio_unit: parseFloat(v.productos.precio_venta),
                total: parseFloat(v.ingreso_total)
            });
        });

        compras.forEach(c => {
            historialCompleto.push({
                fecha: c.fecha,
                tipo: 'compra',
                producto: c.productos.nombre,
                cantidad: c.cantidad,
                precio_unit: parseFloat(c.productos.precio_compra),
                total: parseFloat(c.costo_total)
            });
        });

        // 5. Devolver el arreglo unificado (el ordenamiento por fecha lo resolverá el cliente)
        res.json(historialCompleto);

    } catch (error) {
        console.error("Error consultando historial completo:", error);
        res.status(500).json({ error: 'No se pudo obtener el historial del período solicitado.' });
    }
});

const PORT = 3000;
app.listen(PORT, () => {
    console.log(`Servidor Express corriendo en http://localhost:${PORT}`);
});