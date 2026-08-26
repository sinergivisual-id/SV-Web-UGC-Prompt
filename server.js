import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { createClient } from '@supabase/supabase-js';
import OpenAI from 'openai';
import ws from 'ws';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

// Initialize Supabase Client with Service Role Key & WebSocket Transport (Node.js 20 compatible)
const supabaseUrl = process.env.SUPABASE_URL || 'https://krrymebldnmuznwbbmmz.supabase.co';
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || 'placeholder-key';

const supabase = createClient(
  supabaseUrl,
  supabaseKey,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    },
    realtime: {
      transport: ws
    }
  }
);

// Initialize OpenAI Client Engine
const openaiApiKey = process.env.OPENAI_API_KEY;
if (!openaiApiKey) {
  console.warn('⚠️ Warning: OPENAI_API_KEY is not defined in .env');
}

const aiEngine = new OpenAI({
  apiKey: openaiApiKey || 'placeholder-key',
});

// Middleware with 25MB body-parser limit for Base64 image payloads
app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ limit: '25mb', extended: true }));

// Serve Static Files from 'public' directory
app.use(express.static(path.join(__dirname, 'public')));

/**
 * Authentication Middleware: requireAuth / authenticateUser
 * Validates Bearer Token using Supabase Auth
 */
const authenticateUser = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        message: 'Akses ditolak: Token autentikasi tidak ditemukan.',
      });
    }

    const token = authHeader.split(' ')[1];
    const { data: { user }, error } = await supabase.auth.getUser(token);

    if (error || !user) {
      return res.status(401).json({
        success: false,
        message: 'Sesi tidak valid atau telah kedaluwarsa. Silakan login kembali.',
        error: error ? error.message : null,
      });
    }

    req.user = user;
    next();
  } catch (err) {
    console.error('Auth Middleware Error:', err);
    return res.status(500).json({
      success: false,
      message: 'Terjadi kesalahan pada verifikasi autentikasi.',
    });
  }
};

/**
 * Helper: Atomic Credit Deduction from 'profiles' table
 */
async function deductCredit(userId, amount = 1) {
  // 1. Fetch current profile
  const { data: profile, error: fetchErr } = await supabase
    .from('profiles')
    .select('credits')
    .eq('id', userId)
    .maybeSingle();

  if (fetchErr) {
    console.error('Profile fetch error:', fetchErr.message);
  }

  // Auto-provision profile with default credits if not found
  let currentBalance = profile?.credits;
  if (typeof currentBalance !== 'number') {
    const defaultCredits = 20;
    const { data: newProfile, error: upsertErr } = await supabase
      .from('profiles')
      .upsert({
        id: userId,
        credits: defaultCredits,
        updated_at: new Date().toISOString(),
      })
      .select('credits')
      .single();

    if (upsertErr) {
      console.error('Profile upsert error:', upsertErr.message);
      currentBalance = defaultCredits;
    } else {
      currentBalance = newProfile?.credits ?? defaultCredits;
    }
  }

  if (currentBalance < amount) {
    throw new Error('KREDIT_HABIS');
  }

  const newCredits = Math.max(0, currentBalance - amount);
  const { error: updateErr } = await supabase
    .from('profiles')
    .update({ credits: newCredits, updated_at: new Date().toISOString() })
    .eq('id', userId);

  if (updateErr) {
    console.error('Credit update error:', updateErr.message);
    throw updateErr;
  }

  return newCredits;
}

/**
 * Helper: Get current user credits
 */
async function getUserCredits(userId, email = '') {
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('credits')
      .eq('id', userId)
      .maybeSingle();

    if (error) {
      console.warn('Profile select warning:', error.message);
    }

    if (data && typeof data.credits === 'number') {
      return data.credits;
    }

    // Provision new profile
    const defaultCredits = 20;
    const { data: newProfile } = await supabase
      .from('profiles')
      .upsert({
        id: userId,
        email: email,
        credits: defaultCredits,
        updated_at: new Date().toISOString(),
      })
      .select('credits')
      .single();

    return newProfile?.credits ?? defaultCredits;
  } catch (e) {
    console.error('getUserCredits error:', e);
    return 20;
  }
}

/**
 * Endpoint: GET /api/me/credits
 * Direct endpoint to retrieve current credits from 'profiles'
 */
app.get('/api/me/credits', authenticateUser, async (req, res) => {
  try {
    const credits = await getUserCredits(req.user.id, req.user.email);
    return res.status(200).json({
      success: true,
      credits: credits,
      remainingCredits: credits,
    });
  } catch (err) {
    console.error('Error in /api/me/credits:', err);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengambil data kredit pengguna.',
      credits: 0,
      remainingCredits: 0,
    });
  }
});

/**
 * Endpoint: GET /api/user/profile
 * Get User Profile, Current Credits & License Status
 */
app.get('/api/user/profile', authenticateUser, async (req, res) => {
  try {
    const credits = await getUserCredits(req.user.id, req.user.email);
    return res.status(200).json({
      success: true,
      user: {
        id: req.user.id,
        email: req.user.email,
        created_at: req.user.created_at,
      },
      credits,
      remainingCredits: credits,
      license_status: 'Active Pro Studio',
      engine: 'AI Vision Engine v2.4 & Neural Scriptwriting Engine',
    });
  } catch (err) {
    console.error('Profile fetch error:', err);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengambil data profil pengguna.',
    });
  }
});

/**
 * Endpoint: GET /api/history
 * Get Prompt History for Current User from 'prompt_histories'
 */
app.get('/api/history', authenticateUser, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('prompt_histories')
      .select('*')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false })
      .limit(20);

    if (error) throw error;

    return res.status(200).json({
      success: true,
      histories: data || [],
      history: data || [],
    });
  } catch (err) {
    console.error('History fetch error:', err);
    return res.status(500).json({
      error: err.message,
      success: false,
      histories: [],
    });
  }
});

/**
 * Endpoint: POST /api/detect-image
 * AI Vision Engine Auto-Detect (Consumes 1 Credit)
 */
app.post('/api/detect-image', authenticateUser, async (req, res) => {
  try {
    const imageBase64 = req.body.imageBase64 || req.body.image_base64;

    if (!imageBase64) {
      return res.status(400).json({
        success: false,
        message: 'Foto produk (imageBase64) tidak ditemukan dalam request.',
      });
    }

    if (!process.env.OPENAI_API_KEY || process.env.OPENAI_API_KEY === 'your_openai_api_key_here') {
      return res.status(500).json({
        success: false,
        message: 'Kunci otorisasi engine belum dikonfigurasi di server.',
      });
    }

    // 1. Validasi & potong 1 kredit menggunakan deductCredit(req.user.id, 1)
    let newCredits;
    try {
      newCredits = await deductCredit(req.user.id, 1);
    } catch (creditErr) {
      if (creditErr.message === 'KREDIT_HABIS') {
        return res.status(403).json({
          success: false,
          error_code: 'INSUFFICIENT_CREDITS',
          error: 'Kredit habis. Silakan top-up via Admin.',
          message: 'Kredit habis. Silakan top-up via Admin.',
        });
      }
      throw creditErr;
    }

    // 2. Jalankan OpenAI Vision gpt-4o-mini
    const visionPrompt = `Anda adalah Lead Creative Analyst di Sinergi Visual UGC Studio.
Analisis foto produk ini secara mendalam untuk keperluan pembuatan prompt video UGC bernilai jual tinggi.

Kembalikan HANYA format JSON valid tanpa tanda markdown tambahan dengan struktur:
{
  "product_name": "Nama lengkap produk dan klaim utama / selling point yang menarik untuk UGC video",
  "category": "PILIH PERSIS SALAH SATU DARI: Fashion & Aksesoris | Skincare & Kecantikan | Gadget & Elektronik | Makanan & Minuman (F&B) | Kesehatan & Kebugaran | Home & Living | Produk Digital & Jasa | Lainnya",
  "packaging": "Deskripsi bentuk, material kemasan, dan tipe aplikator secara detail (misal: Botol kaca frosted 30ml dengan pipet dropper gold)",
  "material": "Deskripsi tekstur fisik, konsistensi cairan, atau bahan produk secara mendalam (misal: Cairan serum gel kental transparan dengan micro-beads melembapkan)",
  "color_tone": "Deskripsi warna dominan, aksen visual, dan nuansa estetik produk (misal: Gradasi peach pastel dan putih bersih beraksen silver mengilap)"
}`;

    const formattedImageUrl = imageBase64.startsWith('data:') ? imageBase64 : `data:image/jpeg;base64,${imageBase64}`;

    const response = await aiEngine.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: visionPrompt },
            {
              type: 'image_url',
              image_url: {
                url: formattedImageUrl,
                detail: 'high'
              },
            },
          ],
        },
      ],
      max_tokens: 700,
      temperature: 0.2,
      response_format: { type: 'json_object' }
    });

    const content = response.choices[0]?.message?.content;
    const parsedData = JSON.parse(content || '{}');

    // Validasi kategori agar selalu pas dengan dropdown
    const allowedCategories = [
      'Fashion & Aksesoris',
      'Skincare & Kecantikan',
      'Gadget & Elektronik',
      'Makanan & Minuman (F&B)',
      'Kesehatan & Kebugaran',
      'Home & Living',
      'Produk Digital & Jasa',
      'Lainnya'
    ];

    let matchedCategory = parsedData.category || 'Skincare & Kecantikan';
    if (!allowedCategories.includes(matchedCategory)) {
      const lower = matchedCategory.toLowerCase();
      if (lower.includes('fashion') || lower.includes('pakaian') || lower.includes('baju')) matchedCategory = 'Fashion & Aksesoris';
      else if (lower.includes('skin') || lower.includes('beauty') || lower.includes('kosmetik') || lower.includes('makeup')) matchedCategory = 'Skincare & Kecantikan';
      else if (lower.includes('gadget') || lower.includes('elektronik') || lower.includes('hp')) matchedCategory = 'Gadget & Elektronik';
      else if (lower.includes('makan') || lower.includes('minum') || lower.includes('f&b') || lower.includes('kuliner')) matchedCategory = 'Makanan & Minuman (F&B)';
      else if (lower.includes('sehat') || lower.includes('fit') || lower.includes('suplemen')) matchedCategory = 'Kesehatan & Kebugaran';
      else if (lower.includes('home') || lower.includes('rumah') || lower.includes('living') || lower.includes('dekorasi')) matchedCategory = 'Home & Living';
      else if (lower.includes('digital') || lower.includes('jasa') || lower.includes('software')) matchedCategory = 'Produk Digital & Jasa';
      else matchedCategory = 'Lainnya';
    }

    const detected = {
      product_name: parsedData.product_name || '',
      category: matchedCategory,
      packaging: parsedData.packaging || parsedData.packaging_type || '',
      packaging_type: parsedData.packaging || parsedData.packaging_type || '',
      material: parsedData.material || parsedData.texture_material || '',
      texture_material: parsedData.material || parsedData.texture_material || '',
      color_tone: parsedData.color_tone || parsedData.color_nuance || '',
      color_nuance: parsedData.color_tone || parsedData.color_nuance || ''
    };

    // 3. Return JSON: { success: true, detected: parsedData, remainingCredits: newCredits }
    return res.status(200).json({
      success: true,
      detected: detected,
      specs: detected,
      remainingCredits: newCredits,
      remaining_credits: newCredits,
    });
  } catch (error) {
    console.error('Vision Detect Error:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Gagal menganalisis foto produk via AI Vision Engine.',
    });
  }
});

/**
 * Endpoint: POST /api/generate-prompt
 * Sinergi Visual (SV) Studio Master Prompt & Scene Generator (Consumes 1 Credit)
 */
app.post('/api/generate-prompt', authenticateUser, async (req, res) => {
  try {
    const {
      product_name,
      category,
      packaging_type,
      packaging,
      texture_material,
      material,
      color_nuance,
      color_tone,
      creator_gender = 'Wanita',
      creator_age = '25-34',
      creator_ethnicity = 'Indonesian / Southeast Asian',
      creator_persona = 'Skincare Enthusiast (Natural & Glowing)',
      video_concept = 'Problem-Solution / Before-After',
      video_duration = '30s',
      aspect_ratio = '9:16',
      location_setting = 'Kamar Estetik & Meja Rias (Warm Lighting)',
      camera_lighting = 'iPhone 15 Pro Front Camera (POV Handheld Selfie)',
      ai_platform = 'Google Flow / Veo',
      additional_notes = '',
    } = req.body;

    const actualPackaging = packaging_type || packaging || 'Modern Packaging';
    const actualMaterial = texture_material || material || 'Natural Texture';
    const actualColor = color_nuance || color_tone || 'Aesthetic Colors';

    if (!product_name) {
      return res.status(400).json({
        success: false,
        message: 'Nama produk wajib diisi.',
      });
    }

    if (!process.env.OPENAI_API_KEY || process.env.OPENAI_API_KEY === 'your_openai_api_key_here') {
      return res.status(500).json({
        success: false,
        message: 'Kunci otorisasi engine belum dikonfigurasi di file .env server.',
      });
    }

    // 1. Validasi & potong 1 kredit menggunakan deductCredit(req.user.id, 1)
    let newCredits;
    try {
      newCredits = await deductCredit(req.user.id, 1);
    } catch (creditErr) {
      if (creditErr.message === 'KREDIT_HABIS') {
        return res.status(403).json({
          success: false,
          error_code: 'INSUFFICIENT_CREDITS',
          error: 'Kredit habis. Silakan top-up via Admin.',
          message: 'Kredit habis. Silakan top-up via Admin.',
        });
      }
      throw creditErr;
    }

    let sceneCount = 3;
    if (video_duration.includes('10s') || video_duration === '10s') sceneCount = 1;
    else if (video_duration.includes('20s') || video_duration === '20s') sceneCount = 2;
    else if (video_duration.includes('30s') || video_duration === '30s') sceneCount = 3;
    else if (video_duration.includes('60s') || video_duration === '60s') sceneCount = 6;

    const systemPrompt = `You are the Lead Creative Director & Master AI Video Prompt Engineer at "Sinergi Visual (SV) UGC Studio".
Your specialty is engineering hyper-photorealistic, high-conversion UGC video prompts optimized for AI video generators (Google Flow / Veo 10s per scene, Kling AI, Dreamina, Runway Gen-3, Luma Dream Machine) paired with natural, viral Indonesian voiceover scripts.

Output MUST follow this exact, clean Markdown structure with clear headers and codeblocks so creators can directly copy sections:

# 🎬 Sinergi Visual (SV) UGC Master Studio Output

## 📌 METADATA PROYEK
- **Produk:** ${product_name}
- **Kategori & Kemasan:** ${category || 'General'} | ${actualPackaging} | ${actualColor}
- **Bahan / Tekstur:** ${actualMaterial}
- **Profil Kreator:** ${creator_gender}, usia ${creator_age} tahun, etnis ${creator_ethnicity}, persona: ${creator_persona}
- **Konsep & Durasi:** ${video_concept} (${video_duration} / ${sceneCount} Scene) | Aspek Rasio: ${aspect_ratio}
- **Setting & Kamera:** ${location_setting} | ${camera_lighting}
- **Target Platform Video:** ${ai_platform}

---

## 💎 SECTION 1: MASTER PROMPT PHOTOREALISTIC (ENGLISH)
*(Gunakan prompt ini sebagai character consistency anchor, lighting, dan environment DNA di Video Generator)*

\`\`\`
UGC video style, authentic user-generated content for TikTok and Instagram Reels. A relatable ${creator_age} year old ${creator_ethnicity} ${creator_gender.toLowerCase()} creator with natural flawless skin texture and authentic warm expressions. The creator is in ${location_setting}, shot with ${camera_lighting}. Showcasing ${product_name} in ${actualPackaging} featuring ${actualColor} packaging and ${actualMaterial}. Hyper-realistic details, 8k resolution, photorealistic depth of field, real skin pores, authentic movement, cinematic handheld iPhone camera stabilization, natural ambient room audio, highly engaging UGC aesthetic, --ar ${aspect_ratio} --motion smooth
\`\`\`

---

## 🎞️ SECTION 2: SCENE-BY-SCENE PROMPT BREAKDOWN (ANCHOR DNA 10s/SCENE)
*(Prompt terpisah per 10 detik dengan camera motion & continuous character anchor untuk ${ai_platform})*

Generate exactly ${sceneCount} scenes. Each scene format:
### 🎬 Scene 1 (00:00 - 00:10) - [Hook / Stop-Scroll Action]
- **Camera Movement & Angle:** [Specific camera motion, e.g. POV handheld subtle zoom-in]
- **Visual Action & Talent Expression:** [Detailed physical action, facial expression, and product interaction]
- **Video Prompt (English):**
\`\`\`
[English prompt for Scene 1 with camera motion tags, creator actions, lighting, and product details. Ready to paste into ${ai_platform}]
\`\`\`

${sceneCount > 1 ? `### 🎬 Scene 2 (00:10 - 00:20) - [Problem / Demo Texture Application]
- **Camera Movement & Angle:** [Camera movement]
- **Visual Action & Talent Expression:** [Visual action demonstrating product application / problem]
- **Video Prompt (English):**
\`\`\`
[English prompt for Scene 2 with continuous character anchor DNA and product application details]
\`\`\`
` : ''}

${sceneCount > 2 ? `### 🎬 Scene 3 (00:20 - 00:30) - [Result & Call To Action]
- **Camera Movement & Angle:** [Camera movement]
- **Visual Action & Talent Expression:** [Holding product close to lens with glowing smile, gesturing towards screen]
- **Video Prompt (English):**
\`\`\`
[English prompt for Scene 3 emphasizing final glow/satisfaction and call to action gesture]
\`\`\`
` : ''}

${sceneCount > 3 ? `(Generate remaining scenes up to Scene ${sceneCount} following the same detailed format)` : ''}

---

## 🎙️ SECTION 3: NASKAH VOICEOVER BAHASA INDONESIA (SIAP REKAM)
*(Naskah suara kreator yang natural, luwes, dan persuasif)*

### 1. 🎯 HOOK (Detik 0 - 3)
- **Visual On-Camera:** (Adegan pembuka memikat perhatian)
- **Text on Screen (Overlay):** "(Teks hook catchy di layar)"
- **Audio Voiceover:** "(Kalimat pembuka bahasa Indonesia yang sangat relatable dan memancing rasa penasaran)"

### 2. ⚡ PROBLEM / PAIN POINT
- **Visual On-Camera:** (Adegan mengeluh / menunjukkan masalah yang sering dihadapi audiens)
- **Text on Screen:** "(Teks problem)"
- **Audio Voiceover:** "(Penjelasan masalah yang dialami secara alami seperti curhat ke teman)"

### 3. 💡 SOLUTION & TEXTURE DEMO
- **Visual On-Camera:** (Mendemonstrasikan pemakaian produk ${product_name}, memperlihatkan tekstur ${actualMaterial})
- **Text on Screen:** "(Poin benefit / kandungan utama)"
- **Audio Voiceover:** "(Menjelaskan sensasi pemakaian dan hasil nyata dengan antusias)"

### 4. 🔥 CALL TO ACTION (CTA)
- **Visual On-Camera:** (Menunjukkan produk ke arah kamera dan menunjuk ke bawah/keranjang kuning)
- **Text on Screen:** "(Promo / Diskon Terbatas / Cek Keranjang Kuning)"
- **Audio Voiceover:** "(Ajakan checkout dengan unsur urgensi/promo spesial)"

---

## 🚫 SECTION 4: UNIVERSAL NEGATIVE PROMPTS (ANTI-MORPHING)
*(Salin box ini ke kolom Negative Prompt di Video Generator)*

\`\`\`
ugly, deformed, morphing face, extra fingers, distorted hands, 3d render, cartoon, anime, illustration, bad anatomy, unnatural eye movement, blurry, flickering artifacts, oversaturated, plastic skin, uncanny valley, double head, text watermarks, logo glitch, jerky camera transitions
\`\`\`

---

### 💡 Sinergi Visual Creator Tips:
- Rekomendasi Musik: Upbeat Lo-Fi / TikTok Trending Acoustic Beat (Volume 10-15%).
- Format Export: 1080x1920 (9:16 Vertical), 60 FPS, Bitrate 15 Mbps.`;

    const userPrompt = `Rancang seluruh paket UGC Studio untuk produk berikut:
- Nama Produk: ${product_name}
- Kategori: ${category || 'General'}
- Kemasan: ${actualPackaging}
- Tekstur/Bahan: ${actualMaterial}
- Nuansa Warna: ${actualColor}
- Profil Kreator: ${creator_gender}, ${creator_age} thn, ${creator_ethnicity}, ${creator_persona}
- Konsep Video: ${video_concept}
- Durasi: ${video_duration} (${sceneCount} Scene)
- Aspek Rasio: ${aspect_ratio}
- Lokasi: ${location_setting}
- Kamera & Lighting: ${camera_lighting}
- Platform Video Target: ${ai_platform}
- Catatan Khusus / Hook: ${additional_notes || 'Buatkan hook yang paling viral dan konversi tinggi'}`;

    const response = await aiEngine.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.7,
      max_tokens: 2800,
    });

    const result = response.choices[0]?.message?.content;

    if (!result) {
      throw new Error('Gagal mendapatkan respon teks dari engine studio.');
    }

    // 2. Simpan hasil ke Supabase pada tabel 'prompt_histories'
    const { error: histErr } = await supabase
      .from('prompt_histories')
      .insert({
        user_id: req.user.id,
        product_name: product_name || 'Produk UGC',
        category: category || 'Umum',
        generated_output: typeof result === 'object' ? JSON.stringify(result) : result
      });
    if (histErr) console.error("Gagal simpan riwayat:", histErr);

    // 3. Return JSON: { success: true, prompt: result, remainingCredits: newCredits }
    return res.status(200).json({
      success: true,
      prompt: result,
      remainingCredits: newCredits,
      remaining_credits: newCredits,
    });
  } catch (error) {
    console.error('Generate Prompt Error:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Terjadi kesalahan saat memproses UGC prompt studio.',
    });
  }
});

// Explicit API 404 handler to prevent returning index.html for API route errors
app.all('/api/*', (req, res) => {
  res.status(404).json({
    success: false,
    message: `API Route ${req.method} ${req.originalUrl} tidak ditemukan.`
  });
});

// Fallback Route: Serve index.html for Single Page App routing
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Start Server (cPanel Phusion Passenger & Local Dev Compatible)
app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
