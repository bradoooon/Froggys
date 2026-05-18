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
// RUTA 2: Procesar la voz con lógica local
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

        // Primero buscar dígitos
        const digitMatch = textoLower.match(/\b(\d+)\b/);
        if (digitMatch) {
            cantidad = parseInt(digitMatch[1]);
        } else {
            // Luego buscar palabras numéricas
            for (const [word, val] of Object.entries(numWords)) {
                if (textoLower.includes(word)) { cantidad = val; break; }
            }
        }

        if (!cantidad || cantidad <= 0) {
            return res.status(400).json({ error: 'No detecté la cantidad.' });
        }

        // ── 3. Detectar producto (busca en BD directamente) ─
        const { data: productos, error: prodListErr } = await supabase
            .from('productos')
            .select('*');

        if (prodListErr) throw prodListErr;

        // Busca qué producto del catálogo aparece en el texto
        const encontrado = productos.find(p =>
            textoLower.includes(p.nombre.toLowerCase())
        );

        if (!encontrado) {
            return res.status(400).json({
                error: `No reconocí el producto. Productos válidos: ${productos.map(p => p.nombre).join(', ')}`
            });
        }

        // ── 4. Actualizar stock ─────────────────────────────
        let nuevoStock = encontrado.stock;
        if (accion === 'venta')  nuevoStock -= cantidad;
        if (accion === 'compra') nuevoStock += cantidad;

        if (nuevoStock < 0) {
            return res.status(400).json({
                error: `Stock insuficiente. Solo hay ${encontrado.stock} unidades de ${encontrado.nombre}.`
            });
        }

        await supabase
            .from('productos')
            .update({ stock: nuevoStock })
            .eq('id', encontrado.id);

        // ── 5. Registrar movimientos en historial ─────────────────
        if (accion === 'venta') {
            const ingreso = cantidad * encontrado.precio_venta;
            await supabase.from('ventas').insert([{
                producto_id: encontrado.id,
                cantidad: cantidad,
                ingreso_total: ingreso
            }]);
        } 
        else if (accion === 'compra') {
            const costo = cantidad * encontrado.precio_compra;
            await supabase.from('compras').insert([{
                producto_id: encontrado.id,
                cantidad: cantidad,
                costo_total: costo
            }]);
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
            prompt:   'Vendí, compré, bolis, limón, tamarindo, mango, fresa, coco',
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

const PORT = 3000;
app.listen(PORT, () => {
    console.log(`Servidor Express corriendo en http://localhost:${PORT}`);
});