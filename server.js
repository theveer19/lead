require("dotenv").config();

const express = require("express");
const cors = require("cors");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const csv = require("csv-parser");
const twilio = require("twilio");
const { GoogleGenerativeAI } = require("@google/generative-ai");

// ─────────────────────────────────────────────
// App Init
// ─────────────────────────────────────────────
const app = express();
const PORT = process.env.PORT || 3000;

// ─────────────────────────────────────────────
// Middleware
// ─────────────────────────────────────────────
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ─────────────────────────────────────────────
// Twilio Client
// ─────────────────────────────────────────────
const twilioClient = twilio(process.env.TWILIO_SID, process.env.TWILIO_AUTH);
const TWILIO_WHATSAPP_NUMBER = process.env.TWILIO_WHATSAPP_NUMBER;

// ─────────────────────────────────────────────
// Gemini Client
// ─────────────────────────────────────────────
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const geminiModel = genAI.getGenerativeModel({ model: "gemini-1.5-flash" });

// ─────────────────────────────────────────────
// Uploads Folder
// ─────────────────────────────────────────────
const UPLOADS_DIR = path.join(__dirname, "uploads");
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  console.log("📁 Created uploads/ directory");
}

// ─────────────────────────────────────────────
// Multer Config
// ─────────────────────────────────────────────
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const unique = `${Date.now()}-${file.originalname}`;
    cb(null, unique);
  },
});

const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    if (file.mimetype === "text/csv" || file.originalname.endsWith(".csv")) {
      cb(null, true);
    } else {
      cb(new Error("Only CSV files are allowed"), false);
    }
  },
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
});

// ─────────────────────────────────────────────
// Helper: Format phone number
// ─────────────────────────────────────────────
function formatWhatsAppNumber(phone) {
  // Remove all non-digit characters
  let cleaned = String(phone).replace(/\D/g, "");

  // Add country code if missing (defaulting to +91 India)
  if (cleaned.length === 10) {
    cleaned = "91" + cleaned;
  }

  return `whatsapp:+${cleaned}`;
}

// ─────────────────────────────────────────────
// Helper: Parse CSV file
// ─────────────────────────────────────────────
function parseCSV(filePath) {
  return new Promise((resolve, reject) => {
    const results = [];
    fs.createReadStream(filePath)
      .pipe(csv())
      .on("data", (row) => {
        // Support flexible column names: name/Name/NAME, phone/Phone/PHONE/number
        const name =
          row.name || row.Name || row.NAME || row.full_name || "Friend";
        const phone =
          row.phone || row.Phone || row.PHONE || row.number || row.mobile;

        if (phone) {
          results.push({ name: name.trim(), phone: String(phone).trim() });
        } else {
          console.warn("⚠️  Skipping row — no phone found:", row);
        }
      })
      .on("end", () => resolve(results))
      .on("error", (err) => reject(err));
  });
}

// ─────────────────────────────────────────────
// Helper: Send WhatsApp message via Twilio
// ─────────────────────────────────────────────
async function sendWhatsAppMessage(to, message) {
  const formattedTo = formatWhatsAppNumber(to);
  try {
    const result = await twilioClient.messages.create({
      from: TWILIO_WHATSAPP_NUMBER,
      to: formattedTo,
      body: message,
    });
    console.log(`✅ Sent to ${formattedTo} | SID: ${result.sid}`);
    return { success: true, sid: result.sid, to: formattedTo };
  } catch (err) {
    console.error(`❌ Failed to send to ${formattedTo}:`, err.message);
    return { success: false, error: err.message, to: formattedTo };
  }
}

// ─────────────────────────────────────────────
// Helper: Get AI response from Gemini
// ─────────────────────────────────────────────
async function getAIResponse(userMessage) {
  const systemPrompt = `You are an elite sales representative for a high-converting WhatsApp automation SaaS product.

Your communication style:
- Keep replies SHORT (2-4 sentences max)
- Be PERSUASIVE and confident, never pushy
- Always ask ONE closing question to drive the conversation forward
- Use casual, friendly tone — like a real human texting
- Highlight VALUE and solve pain points
- Push toward booking a demo or making a purchase
- Use power words: "exclusive", "instantly", "imagine", "results", "proven"
- Never use filler phrases like "Great question!" or "Certainly!"
- If they show interest, push for commitment (call, demo, purchase)
- If they have objections, reframe with a benefit

Product: WhatsApp Automation SaaS that sends bulk WhatsApp messages, auto-replies with AI, and converts leads 3x faster.

User message: ${userMessage}

Reply as if you are texting — short, punchy, and persuasive. End with a question.`;

  try {
    const result = await geminiModel.generateContent(systemPrompt);
    const text = result.response.text();
    console.log(`🤖 Gemini reply generated (${text.length} chars)`);
    return text.trim();
  } catch (err) {
    console.error("❌ Gemini API error:", err.message);
    return "Hey! Thanks for reaching out. We help businesses automate WhatsApp and close leads 3x faster. Want to see a quick demo? 🚀";
  }
}

// ─────────────────────────────────────────────
// Route: Health Check
// ─────────────────────────────────────────────
app.get("/", (req, res) => {
  res.json({
    status: "running",
    message: "WhatsApp Automation SaaS Backend",
    endpoints: {
      upload: "POST /upload",
      webhook: "POST /webhook",
      health: "GET /health",
    },
  });
});

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    timestamp: new Date().toISOString(),
    env: {
      twilio: !!process.env.TWILIO_SID,
      gemini: !!process.env.GEMINI_API_KEY,
      twilioNumber: process.env.TWILIO_WHATSAPP_NUMBER || "NOT SET",
    },
  });
});

// ─────────────────────────────────────────────
// Route A: CSV Upload & Bulk Send
// POST /upload
// ─────────────────────────────────────────────
app.post("/upload", upload.single("csv"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No CSV file uploaded. Use field name: csv" });
  }

  const filePath = req.file.path;
  const customMessage = req.body.message || null;

  console.log(`\n📤 CSV uploaded: ${req.file.originalname}`);

  let leads = [];
  try {
    leads = await parseCSV(filePath);
    console.log(`📋 Parsed ${leads.length} leads from CSV`);
  } catch (err) {
    console.error("❌ CSV parse error:", err.message);
    return res.status(400).json({ error: "Failed to parse CSV", details: err.message });
  }

  if (leads.length === 0) {
    return res.status(400).json({
      error: "No valid leads found in CSV",
      hint: "CSV must have columns: name, phone",
    });
  }

  // Send messages in parallel with concurrency control
  const results = { sent: [], failed: [] };
  const BATCH_SIZE = 5; // Twilio rate limit protection

  for (let i = 0; i < leads.length; i += BATCH_SIZE) {
    const batch = leads.slice(i, i + BATCH_SIZE);
    const batchPromises = batch.map(async (lead) => {
      const message =
        customMessage ||
        `Hi ${lead.name}! 👋\n\nWe help businesses like yours automate WhatsApp marketing and close leads *3x faster* using AI.\n\n🚀 Imagine responding to every lead instantly — 24/7 — without lifting a finger.\n\nInterested in a FREE demo? Just reply *YES* and I'll set it up for you! ✅`;

      const result = await sendWhatsAppMessage(lead.phone, message);
      if (result.success) {
        results.sent.push({ name: lead.name, phone: lead.phone, sid: result.sid });
      } else {
        results.failed.push({ name: lead.name, phone: lead.phone, error: result.error });
      }
    });

    await Promise.all(batchPromises);

    // Small delay between batches to respect rate limits
    if (i + BATCH_SIZE < leads.length) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  // Cleanup uploaded file
  fs.unlink(filePath, () => {});

  console.log(`\n📊 Results — Sent: ${results.sent.length} | Failed: ${results.failed.length}\n`);

  res.json({
    success: true,
    total: leads.length,
    sent: results.sent.length,
    failed: results.failed.length,
    details: results,
  });
});

// ─────────────────────────────────────────────
// Route B: Twilio Webhook — Incoming Messages
// POST /webhook
// ─────────────────────────────────────────────
app.post("/webhook", async (req, res) => {
  try {
    const incomingMsg = req.body.Body || "";
    const senderNumber = req.body.From || ""; // e.g. whatsapp:+919876543210
    const profileName = req.body.ProfileName || "there";

    console.log(`\n📩 Incoming message`);
    console.log(`   From   : ${senderNumber}`);
    console.log(`   Name   : ${profileName}`);
    console.log(`   Message: ${incomingMsg}`);

    if (!incomingMsg || !senderNumber) {
      console.warn("⚠️  Empty message or sender — ignoring");
      return res.status(200).send("<Response></Response>");
    }

    // Get AI-generated sales reply
    const aiReply = await getAIResponse(incomingMsg);
    console.log(`🤖 AI Reply: ${aiReply}`);

    // Send reply back via Twilio
    await twilioClient.messages.create({
      from: TWILIO_WHATSAPP_NUMBER,
      to: senderNumber,
      body: aiReply,
    });

    console.log(`✅ Auto-reply sent to ${senderNumber}`);

    // Respond with empty TwiML (Twilio expects this)
    res.set("Content-Type", "text/xml");
    res.status(200).send("<Response></Response>");
  } catch (err) {
    console.error("❌ Webhook error:", err.message);
    res.set("Content-Type", "text/xml");
    res.status(200).send("<Response></Response>");
  }
});

// ─────────────────────────────────────────────
// Route: Single Message Send (utility)
// POST /send
// Body: { phone: "9876543210", message: "Hello!" }
// ─────────────────────────────────────────────
app.post("/send", async (req, res) => {
  const { phone, message } = req.body;

  if (!phone || !message) {
    return res.status(400).json({ error: "phone and message are required" });
  }

  const result = await sendWhatsAppMessage(phone, message);

  if (result.success) {
    res.json({ success: true, sid: result.sid, to: result.to });
  } else {
    res.status(500).json({ success: false, error: result.error, to: result.to });
  }
});

// ─────────────────────────────────────────────
// Route: Test AI (utility)
// POST /test-ai
// Body: { message: "I want to know more" }
// ─────────────────────────────────────────────
app.post("/test-ai", async (req, res) => {
  const { message } = req.body;
  if (!message) {
    return res.status(400).json({ error: "message is required" });
  }

  const reply = await getAIResponse(message);
  res.json({ input: message, reply });
});

// ─────────────────────────────────────────────
// Global Error Handler
// ─────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error("🔥 Unhandled error:", err.message);
  if (err.code === "LIMIT_FILE_SIZE") {
    return res.status(400).json({ error: "File too large. Max 5MB." });
  }
  res.status(500).json({ error: err.message || "Internal Server Error" });
});

// ─────────────────────────────────────────────
// Start Server
// ─────────────────────────────────────────────
app.listen(PORT, () => {
  console.log("\n╔══════════════════════════════════════════╗");
  console.log("║   WhatsApp Automation SaaS — RUNNING     ║");
  console.log("╚══════════════════════════════════════════╝");
  console.log(`\n🚀 Server     : http://localhost:${PORT}`);
  console.log(`📤 Upload     : POST http://localhost:${PORT}/upload`);
  console.log(`🔗 Webhook    : POST http://localhost:${PORT}/webhook`);
  console.log(`📨 Send       : POST http://localhost:${PORT}/send`);
  console.log(`🤖 Test AI    : POST http://localhost:${PORT}/test-ai`);
  console.log(`❤️  Health     : GET  http://localhost:${PORT}/health`);
  console.log("\n📋 Required ENV vars:");
  console.log(`   TWILIO_SID           : ${process.env.TWILIO_SID ? "✅ SET" : "❌ MISSING"}`);
  console.log(`   TWILIO_AUTH          : ${process.env.TWILIO_AUTH ? "✅ SET" : "❌ MISSING"}`);
  console.log(`   TWILIO_WHATSAPP_NUMBER: ${process.env.TWILIO_WHATSAPP_NUMBER || "❌ MISSING"}`);
  console.log(`   GEMINI_API_KEY       : ${process.env.GEMINI_API_KEY ? "✅ SET" : "❌ MISSING"}`);
  console.log("");
});