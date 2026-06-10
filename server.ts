import express, { Request, Response } from "express";
import path from "path";
import multer from "multer";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type } from "@google/genai";
import { initializeApp } from "firebase/app";
import { 
  getFirestore, 
  collection, 
  doc, 
  getDocs, 
  getDoc,
  setDoc, 
  addDoc, 
  updateDoc, 
  deleteDoc, 
  query, 
  orderBy, 
  where, 
  limit, 
  writeBatch 
} from "firebase/firestore";
import firebaseConfig from "./firebase-applet-config.json";
import dotenv from "dotenv";

dotenv.config();

// Initialize Firebase Client DB on the Server
const appInstance = initializeApp(firebaseConfig);
const db = getFirestore(appInstance, firebaseConfig.firestoreDatabaseId);

// Firestore Error Handler helper conforming to firebase integration specs
enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
  }
}

function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: "Server-Admin",
      email: "server@voiceops.local"
    },
    operationType,
    path
  };
  console.error('Firestore Server Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

// ----------------------------------------------------
// Seed Inventory if empty so the shop starts with items
// ----------------------------------------------------
async function seedInventoryIfEmpty() {
  try {
    const q = query(collection(db, "inventory"), limit(1));
    const snapshot = await getDocs(q).catch((err: any) => 
      handleFirestoreError(err, OperationType.LIST, "inventory")
    );
    if (snapshot.empty) {
      const seedItems = [
        { name: "ayam bakar", qty: 15, category: "makanan", price: 18000 },
        { name: "es teh manis", qty: 30, category: "minuman", price: 5000 },
        { name: "es batu", qty: 50, category: "bahan", price: 2000 },
        { name: "nasi goreng", qty: 20, category: "makanan", price: 15000 },
        { name: "bakso sapi", qty: 25, category: "makanan", price: 17000 },
        { name: "mie goreng", qty: 18, category: "makanan", price: 13000 },
        { name: "teh tawar", qty: 40, category: "minuman", price: 3000 },
        { name: "ayam goreng", qty: 12, category: "makanan", price: 16000 }
      ];
      const batch = writeBatch(db);
      seedItems.forEach(item => {
        const docRef = doc(collection(db, "inventory"));
        batch.set(docRef, item);
      });
      await batch.commit().catch((err: any) => 
        handleFirestoreError(err, OperationType.WRITE, "inventory/batch_seed")
      );
      console.log("Database inventory successfully seeded with default items.");
    }
  } catch (err) {
    console.error("Failed to seed inventory:", err);
  }
}

// Lazily Initialize Gemini Client to avoid crash if API key is not yet set up
function getGeminiClient(customKey?: string): GoogleGenAI {
  const key = (customKey && customKey.trim()) || process.env.GEMINI_API_KEY;
  if (!key || key === "MY_GEMINI_API_KEY") {
    throw new Error("GEMINI_API_KEY tidak dikonfigurasi. Silakan pasang di menu Settings aplikasi atau tab Settings > Secrets.");
  }
  return new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      }
    }
  });
}

// Robust Helper to execute generateContent with exponential backoff retry for transient errors (429, 503, 500)
async function callGeminiWithRetry(ai: GoogleGenAI, model: string, payload: any, config: any, maxRetries = 2) {
  let delay = 400; // start at 400ms
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: model,
        contents: payload,
        config: config
      });
      if (response && response.text) {
        return response;
      }
    } catch (err: any) {
      const errMsg = err.message || String(err);
      console.warn(`[RETRY LOG] Model ${model} attempt ${attempt} failed: ${errMsg}`);
      
      const isTransient = 
        errMsg.includes("503") || 
        errMsg.includes("429") || 
        errMsg.includes("500") || 
        errMsg.toLowerCase().includes("unavailable") || 
        errMsg.toLowerCase().includes("resource_exhausted") || 
        errMsg.toLowerCase().includes("internal error") || 
        errMsg.toLowerCase().includes("quota") ||
        errMsg.toLowerCase().includes("temporary");

      if (attempt === maxRetries || !isTransient) {
        throw err;
      }
      
      console.log(`[RETRY LOG] Waiting ${delay}ms before retrying model ${model} (attempt ${attempt + 1}/${maxRetries})...`);
      await new Promise(resolve => setTimeout(resolve, delay));
      delay *= 2; // exponential backoff
    }
  }
}

async function startServer() {
  const app = express();
  app.use(express.json());

  // Configure Multer for In-Memory uploads
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 } // 10MB Limit
  });

  // Seed default data
  await seedInventoryIfEmpty();

  // ----------------------------------------------------
  // API Endpoints
  // ----------------------------------------------------

  const getShopId = (req: Request): string => {
    return (req.header("x-shop-id") || req.query.shopId || req.body?.shopId || "default_shop") as string;
  };

  // 1. GET Inventory list
  app.get("/api/inventory", async (req: Request, res: Response) => {
    try {
      const shopId = getShopId(req);
      const q = query(collection(db, "inventory"), where("shopId", "==", shopId));
      const snapshot = await getDocs(q).catch((err: any) => 
        handleFirestoreError(err, OperationType.LIST, "inventory")
      );
      const items: any[] = [];
      snapshot.forEach(docSnap => {
        items.push({ id: docSnap.id, ...docSnap.data() });
      });
      // Sort in-memory to prevent needing custom Firestore composite indexes
      items.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
      res.json(items);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // 2. Add/Edit Inventory Item manually
  app.post("/api/inventory", async (req: Request, res: Response) => {
    try {
      const shopId = getShopId(req);
      const { id, name, qty, category, price } = req.body;
      if (!name || qty === undefined || !category) {
        return res.status(400).json({ error: "Missing fields" });
      }

      const cleanName = name.toLowerCase().trim();
      const itemPayload = { 
        name: cleanName, 
        qty: parseInt(qty, 10), 
        category,
        price: price !== undefined ? parseInt(price, 10) : 0,
        shopId // Store the shopId to isolate it
      };

      if (id) {
        const docRef = doc(db, "inventory", id);
        await setDoc(docRef, itemPayload, { merge: true }).catch((err: any) => 
          handleFirestoreError(err, OperationType.WRITE, `inventory/${id}`)
        );
        res.json({ success: true, id });
      } else {
        // Prevent duplicate menu names on insert under the same shop
        const q = query(
          collection(db, "inventory"),
          where("shopId", "==", shopId),
          where("name", "==", cleanName)
        );
        const querySnapshot = await getDocs(q).catch((err: any) => 
          handleFirestoreError(err, OperationType.LIST, "inventory")
        );
        if (!querySnapshot.empty) {
          return res.status(400).json({ error: "Menu dengan nama ini sudah terdaftar bos!" });
        }

        const docRef = await addDoc(collection(db, "inventory"), itemPayload).catch((err: any) => 
          handleFirestoreError(err, OperationType.CREATE, "inventory")
        );
        res.json({ success: true, id: docRef.id });
      }
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // 3. Delete Inventory Item
  app.delete("/api/inventory/:id", async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const docRef = doc(db, "inventory", id);
      await deleteDoc(docRef).catch((err: any) => 
        handleFirestoreError(err, OperationType.DELETE, `inventory/${id}`)
      );
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // 4. GET Active & Completed Orders
  app.get("/api/orders", async (req: Request, res: Response) => {
    try {
      const shopId = getShopId(req);
      const q = query(collection(db, "orders"), where("shopId", "==", shopId));
      const snapshot = await getDocs(q).catch((err: any) => 
        handleFirestoreError(err, OperationType.LIST, "orders")
      );
      const orders: any[] = [];
      snapshot.forEach(docSnap => {
        orders.push({ id: docSnap.id, ...docSnap.data() });
      });
      // Sort in-memory descending by createdAt to prevent needing Firestore composite indexes
      orders.sort((a, b) => {
        const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
        const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
        return timeB - timeA;
      });
      res.json(orders);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // 4b. Create a new Order manually
  app.post("/api/orders", async (req: Request, res: Response) => {
    try {
      const shopId = getShopId(req);
      const { meja, items } = req.body;
      if (!meja || !items || !Array.isArray(items)) {
        return res.status(400).json({ error: "Meja atau item pesanan tidak boleh kosong!" });
      }

      if (items.length === 0) {
        return res.status(400).json({ error: "Pilih minimal 1 menu untuk membuat pesanan, bos!" });
      }

      const itemsWithPrices: any[] = [];

      // 1. Subtract quantities from inventory items and grab prices
      for (const ordItem of items) {
        if (!ordItem || !ordItem.name) continue;
        const itemNameClean = ordItem.name.toLowerCase().trim();
        const reqQty = parseInt(ordItem.qty, 10) || 1;

        const q = query(
          collection(db, "inventory"),
          where("shopId", "==", shopId),
          where("name", "==", itemNameClean)
        );
        const querySnapshot = await getDocs(q).catch((err: any) => 
          handleFirestoreError(err, OperationType.LIST, "inventory")
        );

        if (!querySnapshot.empty) {
          const matchedDoc = querySnapshot.docs[0];
          const docRef = matchedDoc.ref;
          const data = matchedDoc.data();
          const itemPrice = data.price || 0;
          const currentQty = data.qty || 0;
          const nextQty = Math.max(0, currentQty - reqQty);
          
          await updateDoc(docRef, { qty: nextQty }).catch((err: any) => 
            handleFirestoreError(err, OperationType.WRITE, `inventory/${docRef.id}`)
          );

          itemsWithPrices.push({
            name: itemNameClean,
            qty: reqQty,
            price: itemPrice
          });
        }
      }

      // 2. Create client order
      const orderRef = await addDoc(collection(db, "orders"), {
        meja: meja.trim(),
        items: itemsWithPrices,
        status: "active",
        createdAt: new Date().toISOString(),
        shopId
      }).catch((err: any) => 
        handleFirestoreError(err, OperationType.CREATE, "orders")
      );

      res.json({ success: true, id: orderRef.id });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // 4c. Update an Order manually (Edit order)
  app.put("/api/orders/:id", async (req: Request, res: Response) => {
    try {
      const shopId = getShopId(req);
      const { id } = req.params;
      const { meja, items } = req.body;
      if (!meja || !items || !Array.isArray(items)) {
        return res.status(400).json({ error: "Meja atau item pesanan tidak boleh kosong!" });
      }

      if (items.length === 0) {
        return res.status(400).json({ error: "Pesanan tidak boleh kosong bos!" });
      }

      const orderRef = doc(db, "orders", id);
      const orderDoc = await getDoc(orderRef).catch((err: any) =>
        handleFirestoreError(err, OperationType.GET, `orders/${id}`)
      );
      if (!orderDoc.exists()) {
        return res.status(404).json({ error: "Pesanan tidak ditemukan!" });
      }

      // Restore old quantities before rewriting (if active)
      const oldStatus = orderDoc.data()?.status || "active";
      if (oldStatus === "active") {
        const oldItems = orderDoc.data()?.items || [];
        for (const oldItem of oldItems) {
          if (!oldItem || !oldItem.name) continue;
          const q = query(
            collection(db, "inventory"),
            where("shopId", "==", shopId),
            where("name", "==", oldItem.name.toLowerCase().trim())
          );
          const querySnapshot = await getDocs(q).catch((err: any) =>
            handleFirestoreError(err, OperationType.LIST, "inventory")
          );
          if (!querySnapshot.empty) {
            const docRef = querySnapshot.docs[0].ref;
            const currentQty = querySnapshot.docs[0].data().qty || 0;
            const oldQty = parseInt(oldItem.qty, 10) || 0;
            await updateDoc(docRef, { qty: currentQty + oldQty }).catch((err: any) =>
              handleFirestoreError(err, OperationType.WRITE, `inventory/${docRef.id}`)
            );
          }
        }
      }

      // Deduct new quantities
      const itemsWithPrices: any[] = [];
      for (const ordItem of items) {
        if (!ordItem || !ordItem.name) continue;
        const itemNameClean = ordItem.name.toLowerCase().trim();
        const reqQty = parseInt(ordItem.qty, 10) || 1;

        const q = query(
          collection(db, "inventory"),
          where("shopId", "==", shopId),
          where("name", "==", itemNameClean)
        );
        const querySnapshot = await getDocs(q).catch((err: any) =>
          handleFirestoreError(err, OperationType.LIST, "inventory")
        );

        if (!querySnapshot.empty) {
          const matchedDoc = querySnapshot.docs[0];
          const docRef = matchedDoc.ref;
          const data = matchedDoc.data();
          const itemPrice = data.price || 0;

          // Only deduct live inventory stocks if the order is still "active"
          if (oldStatus === "active") {
            const currentQty = data.qty || 0;
            const nextQty = Math.max(0, currentQty - reqQty);
            await updateDoc(docRef, { qty: nextQty }).catch((err: any) =>
              handleFirestoreError(err, OperationType.WRITE, `inventory/${docRef.id}`)
            );
          }

          itemsWithPrices.push({
            name: itemNameClean,
            qty: reqQty,
            price: itemPrice
          });
        }
      }

      await updateDoc(orderRef, {
        meja: meja.trim(),
        items: itemsWithPrices
      }).catch((err: any) =>
        handleFirestoreError(err, OperationType.WRITE, `orders/${id}`)
      );

      res.json({ success: true, id });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // 5. Complete an order (toggle status)
  app.post("/api/orders/:id/complete", async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const orderRef = doc(db, "orders", id);
      const orderDoc = await getDoc(orderRef).catch((err: any) => 
        handleFirestoreError(err, OperationType.GET, `orders/${id}`)
      );
      if (!orderDoc.exists()) {
        return res.status(404).json({ error: "Order not found" });
      }

      const currentStatus = orderDoc.data()?.status;
      const newStatus = currentStatus === "active" ? "completed" : "active";

      await updateDoc(orderRef, { status: newStatus }).catch((err: any) => 
        handleFirestoreError(err, OperationType.WRITE, `orders/${id}`)
      );
      res.json({ success: true, newStatus });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // 6. Delete an order
  app.delete("/api/orders/:id", async (req: Request, res: Response) => {
    try {
      const shopId = getShopId(req);
      const { id } = req.params;
      const orderRef = doc(db, "orders", id);
      
      const orderDoc = await getDoc(orderRef).catch((err: any) =>
        handleFirestoreError(err, OperationType.GET, `orders/${id}`)
      );

      if (orderDoc.exists() && orderDoc.data()?.status === "active") {
        // Restore stock to inventory if active order is deleted
        const oldItems = orderDoc.data()?.items || [];
        for (const oldItem of oldItems) {
          if (!oldItem || !oldItem.name) continue;
          const q = query(
            collection(db, "inventory"),
            where("shopId", "==", shopId),
            where("name", "==", oldItem.name.toLowerCase().trim())
          );
          const querySnapshot = await getDocs(q).catch((err: any) =>
            handleFirestoreError(err, OperationType.LIST, "inventory")
          );
          if (!querySnapshot.empty) {
            const docRef = querySnapshot.docs[0].ref;
            const currentQty = querySnapshot.docs[0].data().qty || 0;
            const oldQty = parseInt(oldItem.qty, 10) || 0;
            await updateDoc(docRef, { qty: currentQty + oldQty }).catch((err: any) =>
              handleFirestoreError(err, OperationType.WRITE, `inventory/${docRef.id}`)
            );
          }
        }
      }

      await deleteDoc(orderRef).catch((err: any) => 
        handleFirestoreError(err, OperationType.DELETE, `orders/${id}`)
      );
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // 7. MULTIMODAL VOICE PROCESSOR Endpoint (/api/process-voice)
  app.post("/api/process-voice", upload.single("audio"), async (req: Request, res: Response) => {
    try {
      const { textCommand } = req.body;
      const clientApiKey = req.headers["x-gemini-api-key"] as string | undefined;
      if (!req.file && !textCommand) {
        return res.status(400).json({ error: "Silakan kirimkan file suara atau ketik instruksi teks." });
      }

      const shopId = getShopId(req);
      // Fetch the latest inventory context to accompany the request
      const qInv = query(collection(db, "inventory"), where("shopId", "==", shopId));
      const inventorySnapshot = await getDocs(qInv).catch((err: any) => 
        handleFirestoreError(err, OperationType.LIST, "inventory")
      );
      const inventoryItems: any[] = [];
      inventorySnapshot.forEach(docSnap => {
        const data = docSnap.data();
        inventoryItems.push({ id: docSnap.id, name: data.name, qty: data.qty, category: data.category, price: data.price || 0 });
      });
      inventoryItems.sort((a, b) => (a.name || "").localeCompare(b.name || ""));

      // Prepare Audio Part for Gemini if exists
      let audioPart: any = null;
      if (req.file) {
        audioPart = {
          inlineData: {
            mimeType: req.file.mimetype || "audio/webm",
            data: req.file.buffer.toString("base64")
          }
        };
      }

      // Prompt and Rules for VoiceOps (Sisca)
      const promptText = `
Anda adalah "Sisca", asisten operasional warung kuliner yang super ramah, ceria, gembira, hangat, dan asyik (tidak kaku sama sekali)!
Tugas Anda: memahami rekaman suara atau tulisan teks pemilik warung lalu memberikan tanggapan suara/teks yang ramah dan ceria.

PENTING - MULTITASKING & INPUT DAFTAR: 
- Pengguna bisa memberikan beberapa instruksi/perintah sekaligus dalam satu ucapan atau tulisan! 
  Misalnya: "Sisca, tambah menu sate kambing harga lima belas ribu stok dua puluh, sekalian ada pesanan meja tiga berupa ayam bakar dua, dan update stok es teh manis jadi tiga puluh porsi."
- Pengguna juga bisa membacakan atau menempelkan list daftar menu tabular buatan sendiri, seperti:
  Ayam Goreng 12 8k
  Nasi Goreng 15 15k
  Juz Buah 20 7k
  Rendang Sapi 7 12k
  Nasi Putih 30 5k
  Jika Anda mendeteksi format baris menu seperti ini (baik lewat tulisan, tempelan teks, maupun rekaman suara), Anda WAJIB memproses KELIMA baris tersebut (tidak boleh hanya menu 1 sampai 4 saja, melainkan KELIMA menu secara lengkap tanpa ada yang tertinggal, termasuk Nasi Putih sebagai menu kelima) ke dalam array tindakan "UPDATE_INVENTORY" dengan operation "SET".
- Anda harus mendeteksi SEMUA perintah tersebut secara cerdas, mengklasifikasikannya ke dalam perintah masing-masing, dan mengembalikan array berisi seluruh tindakan tersebut dalam properti "actions". Dilarang keras melewatkan menu terakhir atau menu ke-5 dari daftar yang diberikan!

ATURAN KECEPATAN & KEPADATAN (CRITICAL FOR SPEED!):
- Ucapkan hasil analisis Anda secara singkat dan ceria, dirangkum dalam properti "voice_response" (Maksimal 1-2 kalimat pendek, padat, lugas. Maksimal 18 kata).
- Gunakan bahasa percakapan lisan yang luwes, santai, dan gembira khas asisten warung yang asyik. Mulai dengan kata seru seperti: "Sip bosku!", "Beres bos!", "Yess bos!", "Siap bos!", "Mantap bosku!", "Ok kakk!".
- Hindari basa-basi panjang agar respons diproses sangat cepat.

Berikut adalah daftar menu/inventory toko saat ini:
${JSON.stringify(inventoryItems, null, 2)}

Petunjuk Analisis Perintah Suara:
1. MENCATAT PESANAN (CREATE_ORDER):
   - Jika ada pesanan makanan/minuman (misal: "meja 4 pesen ayam bakar 2, es teh manis 2"), cocokkan item tersebut dengan data di inventory secara pintar.
   - Deteksi nomor meja ("meja 4" -> "4", jika tidak disebut gunakan "Umum").
   - Kembalikan tindakan ber-type "CREATE_ORDER" dengan properti "meja" dan array "items" (berisi name dan qty).
   - CRITICAL (PERINGATAN STOK HABIS): Jika item yang dipesan memiliki qty = 0 di daftar inventory toko saat ini, Anda wajib mendeteksi bahwa stok item tersebut sudah habis. Sisipkan kalimat peringatan di awal "voice_response" Anda: "Peringatan bosku! Stok [Nama Menu] sudah habis!". Dan jangan masukkan item tersebut ke dalam order list atau kurangi intensitas pesanan.

2. CEK STOK ATAU PENGINGAT (CHECK_STOK):
   - Jika bertanya stok (misal: "stok es teh manis sisa berapa?"), periksa data.
   - Kembalikan tindakan ber-type "CHECK_STOK" dengan properti "items" yang ditanyakan.
   - Jika stoknya 0, Anda wajib menyebutkan bahwa stoknya sudah habis dalam "voice_response".

 3. UPDATE STOK ATAU TAMBAH MENU BARU (UPDATE_INVENTORY):
   - Jika ingin menyuplai/update stok (misal: "tambah stok ayam bakar 10" atau "atur stok jus mangga jadi 15") atau MENDAFTARKAN MENU BARU (misal: "tambah menu baru bakso kuah seharga 15000 rupiah dengan stok 20"), atau menginput daftar seperti "Rendang Sapi 7 12k", kembalikan tindakan ber-type "UPDATE_INVENTORY".
   - Deteksi operasi: "ADD" (tambah), "SET" (atur langsung), atau "SUBTRACT" (kurangi).
   - AKURASI NAMA MENU (CRITICAL): Simpan nama menu persis dan lengkap seperti yang diinput/disebutkan! Jangan dipotong, disederhanakan, atau diterjemahkan! Misalkan: "Rendang Sapi" HARUS disimpan dengan nama "rendang sapi" (jangan dipendam/dipotong menjadi "rendang" atau "sapi"!). "Ayam Goreng" harus "ayam goreng" (jangan "ayam"). "Juz Buah" harus "juz buah" (jangan "jus").
   - KHUSUS DAFTAR LEWAT REKAMAN SUARA (AUDIO TRANSCRIPTION RESILIENCE): Jika pemilik warung melisankan/membacakan list menu (contoh: "Ayam Goreng dua belas delapan k, Nasi Goreng lima belas lima belas k, Juz Buah dua puluh tujuh k, Rendang Sapi tujuh dua belas k, Nasi Putih tiga puluh lima k"), harap dimaklumi apabila transkrip suara memiliki salah dengar atau jeda fonetik (seperti 'Rendang Sapi 7' didengar 'Rendang sapi tuju', 'Rendang satu', dll). Anda wajib menebak dengan cerdas bahwa tujuannya adalah mendaftarkan menu-menu tersebut, termasuk menu kelima '"nasi putih"' dengan kuantitas stok '30' dan harga '5000' rupiah. Sering kali pemilik warung menyebutkan 5 menu berturut-turut; Anda WAJIB memproses KELIMA menu tersebut tanpa melewatkan menu kelima (Nasi Putih) atau menu terakhir lainnya! HARAP DIINGAT: Jumlah menu yang dibacakan bisa sangat banyak (misal: 5 menu atau lebih). Jangan membatasi jumlah menu yang diekstrak! Pastikan seluruh item (mulai dari item ke-1, ke-2, ke-3, ke-4, hingga ke-5, ke-6, dan seterusnya) diekstrak semuanya dengan lengkap. KELALAIAN mengekstrak item terakhir atau item ke-5 adalah kesalahan fatal. Periksa seluruh durasi audio dengan teliti dari awal hingga akhir rekaman untuk mendeteksi semua menu yang disebutkan!
   - FORMAT HARGA SHORTHAND "K" (CRITICAL): Selalu konversi format harga "K" (ribu) ke angka bulat rupiah lengkap! Contoh: "8k" -> 8000, "12k" -> 12000, "15k" -> 15000, "7k" -> 7000, "5k" -> 5000, dst.
   - Kategori ("category"): kelompokkan dengan cerdas menjadi "makanan", "minuman", atau "bahan". Contoh: Ayam Goreng, Rendang Sapi, Nasi Goreng, Nasi Putih -> "makanan". Juz Buah, Es Campur, Es Teh -> "minuman". Beras, Cabai -> "bahan".

4. HAPUS MENU (DELETE_INVENTORY):
   - Jika pengguna ingin menghapus/menghilangkan suatu menu makanan/minuman dari persediaan (misal: "Sisca, hapus menu ayam geprek" atau "tolong hilangkan menu es campur dari daftar").
   - Kembalikan tindakan ber-type "DELETE_INVENTORY" dengan array "items" berisi nama menu yang akan dihapus.

5. HAPUS / BATALKAN PESANAN (DELETE_ORDER):
   - Jika pengguna ingin membatalkan/menghapus pesanan meja tertentu (misal: "Sisca, hapus pesanan meja 3" atau "batalkan pesanan meja lima").
   - Kembalikan tindakan ber-type "DELETE_ORDER" dengan properti "meja".

PENTING: Selalu kembalikan respon JSON yang valid sesuai schema berikut!
`;

      // Call Gemini 3.5 Flash Multimodal API with fallback
      const geminiConfig = {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            voice_response: {
              type: Type.STRING,
              description: "Balasan ucapan natural bahasa Indonesia yang sangat ramah, ceria, singkat dan padat (maksimal 1-2 kalimat) yang merangkum seluruh kesuksesan tindakan."
            },
            actions: {
              type: Type.ARRAY,
              description: "Daftar seluruh tindakan yang terdeteksi dari perintah pemilik toko.",
              items: {
                type: Type.OBJECT,
                properties: {
                  type: {
                    type: Type.STRING,
                    enum: ["CREATE_ORDER", "CHECK_STOK", "UPDATE_INVENTORY", "DELETE_INVENTORY", "DELETE_ORDER", "NONE"]
                  },
                  data: {
                    type: Type.OBJECT,
                    properties: {
                      meja: {
                        type: Type.STRING,
                        description: "Nomor meja pesanan (untuk CREATE_ORDER atau DELETE_ORDER)."
                      },
                      items: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            name: {
                              type: Type.STRING,
                              description: "Nama item menu."
                            },
                            qty: {
                              type: Type.INTEGER,
                              description: "Jumlah kuantitas."
                            },
                            operation: {
                              type: Type.STRING,
                              enum: ["ADD", "SET", "SUBTRACT"],
                              description: "Operasi stok (untuk UPDATE_INVENTORY)."
                            },
                            price: {
                              type: Type.INTEGER,
                              description: "Harga menu dalam rupiah jika terdaftar baru atau diupdate harganya."
                            },
                            category: {
                              type: Type.STRING,
                              description: "Kategori menu (makanan/minuman/bahan)."
                            }
                          },
                          required: ["name"]
                        }
                      }
                    }
                  }
                },
                required: ["type"]
              }
            }
          },
          required: ["voice_response", "actions"]
        }
      };

      const contentsPayload: any[] = [];
      if (audioPart) {
        contentsPayload.push(audioPart);
      }
      if (textCommand) {
        contentsPayload.push({ text: `Perintah lisan/tulisan dari pemilik toko: "${textCommand}"` });
      }
      contentsPayload.push({ text: promptText });

      let geminiResponse: any = null;
      let usedModelName = "gemini-3.5-flash";

      // Candidates of available models in order to ensure highest redundancy against 429 quota, 503 high load, and 500 internal errors.
      const candidateModels = [
        "gemini-3.5-flash", 
        "gemini-2.5-flash", 
        "gemini-3.1-flash-lite", 
        "gemini-flash-latest",
        "gemini-3.1-pro-preview"
      ];

      // 1. Try with FULL multimodal payload (audio + text) sequentially
      for (const model of candidateModels) {
        try {
          const ai = getGeminiClient(clientApiKey);
          console.log(`Trying standard payload on model: ${model} with retry...`);
          const response = await callGeminiWithRetry(ai, model, contentsPayload, geminiConfig);
          if (response && response.text) {
            geminiResponse = response;
            usedModelName = model;
            console.log(`Successfully processed using standard payload on model: ${model}`);
            break;
          }
        } catch (err: any) {
          console.warn(`Model ${model} failed with standard payload after retries:`, err.message || err);
        }
      }

      // 2. If it still failed, and we have textCommand (the Web Speech API transcript), try text-ONLY query
      if (!geminiResponse && textCommand) {
        console.warn("All models failed standard payload. Attempting TEXT-ONLY query fallback as a lighter alternative...");
        // Strip out the inlineData (audioPart)
        const textOnlyPayload = contentsPayload.filter(part => !part.inlineData);

        for (const model of candidateModels) {
          try {
            const ai = getGeminiClient(clientApiKey);
            console.log(`Trying TEXT-ONLY payload on model: ${model} with retry...`);
            const response = await callGeminiWithRetry(ai, model, textOnlyPayload, geminiConfig);
            if (response && response.text) {
              geminiResponse = response;
              usedModelName = model;
              console.log(`Successfully processed using TEXT-ONLY fallback on model: ${model}`);
              break;
            }
          } catch (err: any) {
            console.warn(`Model ${model} failed with text-only payload after retries:`, err.message || err);
          }
        }
      }

      // 3. Fallback to Local Offline Heuristic Parser or Friendly Error Message
      if (!geminiResponse) {
        if (textCommand) {
          console.log("All Gemini API models failed with both audio and text payloads. Running local offline heuristic Indonesian parser fallback...");
          const offlineRes = runOfflineHeuristicParser(textCommand, inventoryItems);
          geminiResponse = {
            text: JSON.stringify(offlineRes)
          };
        } else {
          console.error("All Gemini API models failed and no text command transcript is available from browser.");
          // Formulate a friendly voice response suggesting Settings Secrets or manual buttons
          const isMissingKey = (!clientApiKey && (!process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEY === "MY_GEMINI_API_KEY"));
          const voice_response = isMissingKey
            ? "Waduh bos, sepertinya API Key Gemini Anda belum dipasang di Settings. Tolong gunakan tombol manual sementara atau lengkapi di menu Settings ya!"
            : "Waduh bos, kuota harian API Gemini gratisan Anda sudah habis semua. Silakan pasang API Key berbayar yang baru di Settings Secrets atau menu Settings aplikasi ya!";
          
          geminiResponse = {
            text: JSON.stringify({
              voice_response,
              actions: []
            })
          };
        }
      }

      const responseText = geminiResponse.text?.trim() || "{}";
      let resultObj: any = { voice_response: "Beres bosku, sistem aman!", actions: [] };
      try {
        let cleanJsonText = responseText;
        if (cleanJsonText.includes("```")) {
          cleanJsonText = cleanJsonText.replace(/```json/g, "").replace(/```/g, "").trim();
        }
        resultObj = JSON.parse(cleanJsonText);
      } catch (parseError) {
        console.warn("JSON parsing failed, operating fallback response text:", parseError);
        resultObj = {
          voice_response: responseText.slice(0, 150),
          actions: []
        };
      }
      let hasRejectedItem = false;
      const outOfStockNames: string[] = [];

      // ----------------------------------------------------
      // Automatically Modify Database based on Multiple Actions
      // ----------------------------------------------------
      const actionsList = resultObj.actions || [];

      for (const actionItem of actionsList) {
        if (!actionItem) continue;
        
        if (actionItem.type === "CREATE_ORDER" && actionItem.data) {
          const orderData = actionItem.data;
          const items = orderData.items || [];
          const meja = orderData.meja || "Umum";

          if (items.length > 0) {
            const itemsWithPrices: any[] = [];

            // 1. Subtract quantities from inventory items and grab prices
            for (const ordItem of items) {
              if (!ordItem || !ordItem.name) continue;
              const itemNameClean = ordItem.name.toLowerCase().trim();

              const q = query(
                collection(db, "inventory"),
                where("shopId", "==", shopId),
                where("name", "==", itemNameClean)
              );
              const querySnapshot = await getDocs(q).catch((err: any) => 
                handleFirestoreError(err, OperationType.LIST, "inventory")
              );

              if (!querySnapshot.empty) {
                const matchedDoc = querySnapshot.docs[0];
                const docRef = matchedDoc.ref;
                const data = matchedDoc.data();
                const itemPrice = data.price || 0;
                const currentQty = data.qty || 0;
                const reqQty = actionItem.qty || ordItem.qty || 1;

                if (currentQty <= 0) {
                  outOfStockNames.push(data.name);
                  continue; // Skip because out of stock entirely!
                } else if (currentQty < reqQty) {
                  // Insufficient stock, use up whatever is left
                  outOfStockNames.push(`${data.name} (sisa ${currentQty})`);
                  await updateDoc(docRef, { qty: 0 }).catch((err: any) => 
                    handleFirestoreError(err, OperationType.WRITE, `inventory/${docRef.id}`)
                  );
                  itemsWithPrices.push({
                    name: itemNameClean,
                    qty: currentQty,
                    price: itemPrice
                  });
                } else {
                  const nextQty = Math.max(0, currentQty - reqQty);
                  await updateDoc(docRef, { qty: nextQty }).catch((err: any) => 
                    handleFirestoreError(err, OperationType.WRITE, `inventory/${docRef.id}`)
                  );
                  itemsWithPrices.push({
                    name: itemNameClean,
                    qty: reqQty,
                    price: itemPrice
                  });
                }
              } else {
                hasRejectedItem = true;
              }
            }

            // 2. Create client order with historical pricing populated
            if (itemsWithPrices.length > 0) {
              await addDoc(collection(db, "orders"), {
                meja: meja,
                items: itemsWithPrices,
                status: "active",
                createdAt: new Date().toISOString(),
                shopId
              }).catch((err: any) => 
                handleFirestoreError(err, OperationType.CREATE, "orders")
              );
            }
          }
        } else if (actionItem.type === "UPDATE_INVENTORY" && actionItem.data) {
          const items = actionItem.data.items || [];

          for (const item of items) {
            if (!item || !item.name) continue;
            const itemNameClean = item.name.toLowerCase().trim();

            const q = query(
              collection(db, "inventory"),
              where("shopId", "==", shopId),
              where("name", "==", itemNameClean)
            );
            const querySnapshot = await getDocs(q).catch((err: any) => 
              handleFirestoreError(err, OperationType.LIST, "inventory")
            );

            if (!querySnapshot.empty) {
              const matchedDoc = querySnapshot.docs[0];
              const docRef = matchedDoc.ref;
              const data = matchedDoc.data();
              const currentQty = data.qty || 0;
              const inputQty = item.qty !== undefined ? item.qty : 0;
              let nextQty = currentQty;

              if (item.operation === "SET") {
                nextQty = inputQty;
              } else if (item.operation === "SUBTRACT") {
                nextQty = Math.max(0, currentQty - inputQty);
              } else { // default to ADD
                nextQty = currentQty + inputQty;
              }

              const updatePayload: any = { qty: nextQty };
              if (item.price !== undefined && item.price > 0) {
                updatePayload.price = item.price;
              }
              if (item.category) {
                updatePayload.category = item.category;
              }

              await updateDoc(docRef, updatePayload).catch((err: any) => 
                handleFirestoreError(err, OperationType.WRITE, `inventory/${docRef.id}`)
              );
            } else {
              // Logically create new if it does not exist
              const newPrice = item.price !== undefined && item.price > 0 ? item.price : 10000;
              const newCategory = item.category || "makanan";
              const inputQty = item.qty !== undefined ? item.qty : 0;

              await addDoc(collection(db, "inventory"), {
                name: itemNameClean,
                qty: inputQty,
                category: newCategory,
                price: newPrice,
                shopId
              }).catch((err: any) => 
                handleFirestoreError(err, OperationType.CREATE, "inventory")
              );
            }
          }
        } else if (actionItem.type === "DELETE_INVENTORY" && actionItem.data) {
          const items = actionItem.data.items || [];
          for (const item of items) {
            if (!item || !item.name) continue;
            const itemNameClean = item.name.toLowerCase().trim();
            const q = query(
              collection(db, "inventory"),
              where("shopId", "==", shopId),
              where("name", "==", itemNameClean)
            );
            const querySnapshot = await getDocs(q).catch((err: any) => 
              handleFirestoreError(err, OperationType.LIST, "inventory")
            );
            if (!querySnapshot.empty) {
              const docRef = querySnapshot.docs[0].ref;
              await deleteDoc(docRef).catch((err: any) => 
                handleFirestoreError(err, OperationType.DELETE, `inventory/${docRef.id}`)
              );
            }
          }
        } else if (actionItem.type === "DELETE_ORDER" && actionItem.data) {
          const meja = String(actionItem.data.meja || "").toLowerCase().trim();
          if (meja) {
            const q = query(
              collection(db, "orders"),
              where("shopId", "==", shopId),
              where("meja", "==", meja),
              where("status", "==", "active")
            );
            const querySnapshot = await getDocs(q).catch((err: any) =>
              handleFirestoreError(err, OperationType.LIST, "orders")
            );
            for (const docSnap of querySnapshot.docs) {
              const oldItems = docSnap.data()?.items || [];
              for (const oldItem of oldItems) {
                if (!oldItem || !oldItem.name) continue;
                const qInv = query(
                  collection(db, "inventory"),
                  where("shopId", "==", shopId),
                  where("name", "==", oldItem.name.toLowerCase().trim())
                );
                const querySnapshotInv = await getDocs(qInv).catch((err: any) =>
                  handleFirestoreError(err, OperationType.LIST, "inventory")
                );
                if (!querySnapshotInv.empty) {
                  const docRefInv = querySnapshotInv.docs[0].ref;
                  const currentQty = querySnapshotInv.docs[0].data().qty || 0;
                  const oldQty = parseInt(oldItem.qty, 10) || 0;
                  await updateDoc(docRefInv, { qty: currentQty + oldQty }).catch((err: any) =>
                    handleFirestoreError(err, OperationType.WRITE, `inventory/${docRefInv.id}`)
                  );
                }
              }
              await deleteDoc(docSnap.ref).catch((err: any) =>
                handleFirestoreError(err, OperationType.DELETE, `orders/${docSnap.id}`)
              );
            }
          }
        }
      }

      // Maintain backward-compatibility inside response JSON
      const firstAction = actionsList.find((a: any) => a && a.type);
      resultObj.action = firstAction ? firstAction.type : "NONE";
      resultObj.data = firstAction ? firstAction.data : null;

      // Handle custom out-of-stock notification prepend
      if (outOfStockNames.length > 0) {
        const warningStr = `Peringatan bosku! Stok ${outOfStockNames.join(", ")} sudah habis!`;
        if (resultObj.voice_response) {
          resultObj.voice_response = `${warningStr} ${resultObj.voice_response}`;
        } else {
          resultObj.voice_response = warningStr;
        }
        resultObj.hasOutOfStockWarnings = true;
        resultObj.outOfStockItems = outOfStockNames;
      }

      // Override response text if any item was rejected as unregistered menu item
      if (hasRejectedItem) {
        resultObj.voice_response = "maaf pesanan yang anda pesan belum masuk ke menu silahkan pesan menu lainnya terimakasih";
      }

      // Return voice response + raw results to frontend
      res.json(resultObj);

    } catch (err: any) {
      console.error("Error processing voice session:", err);
      res.status(500).json({ error: err.message || "Gagal memproses audio perintah bos." });
    }
  });

  // Global Express JSON Error Handler for api routes to bypass Express' default HTML responder
  app.use("/api", (err: any, req: Request, res: Response, next: any) => {
    console.error("EXPRESS GLOBAL VOICE/API ROUTE ERROR ACTION:", err);
    res.status(500).json({ error: err.message || "Kesalahan internal pada server voice." });
  });

  // ----------------------------------------------------
  // Mount Vite middleware for Assets & SPA serving
  // ----------------------------------------------------
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req: Request, res: Response) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const PORT = 3000;
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`VoiceOps listening at http://0.0.0.0:${PORT}`);
  });
  // ----------------------------------------------------
  // Robust Indonesian Offline Heuristic Fallback Parser
  // ----------------------------------------------------
  function runOfflineHeuristicParser(textCommand: string, inventory: any[]) {
    const cleanText = textCommand.toLowerCase().trim();
    
    // Indonesian word number translation
    const numMap: Record<string, number> = {
      nol: 0, satu: 1, dua: 2, tiga: 3, empat: 4, lima: 5,
      enam: 6, tujuh: 7, delapan: 8, sembilan: 9, sepuluh: 10,
      sebelas: 11, "dua belas": 12, "tiga belas": 13, "empat belas": 14, "lima belas": 15
    };

    const getNumberFromTextAround = (phrase: string, targetItemName: string): number => {
      const idx = phrase.indexOf(targetItemName);
      if (idx === -1) return 1;
      
      const beforeSection = phrase.substring(Math.max(0, idx - 22), idx);
      const afterSection = phrase.substring(idx + targetItemName.length, Math.min(phrase.length, idx + targetItemName.length + 22));
      
      const digitRegex = /\b(\d+)\b/;
      const digitMatchAfter = afterSection.match(digitRegex);
      if (digitMatchAfter) return parseInt(digitMatchAfter[1], 10);
      
      const digitMatchBefore = beforeSection.match(digitRegex);
      if (digitMatchBefore) return parseInt(digitMatchBefore[1], 10);
      
      for (const [word, val] of Object.entries(numMap)) {
        if (afterSection.includes(word) || beforeSection.includes(word)) {
          return val;
        }
      }
      return 1;
    };

    // 1. Detect Table (Meja)
    let mejaNum = "Umum";
    const mejaRegex = /(?:meja|table)\s*([a-zA-Z0-9_]+)/i;
    const mejaMatch = cleanText.match(mejaRegex);
    if (mejaMatch) {
      const rawMeja = mejaMatch[1];
      const numWord = numMap[rawMeja];
      if (numWord !== undefined) {
        mejaNum = String(numWord);
      } else {
        mejaNum = rawMeja.toUpperCase();
      }
    }

    // 2. Identify Action Route
    // Case A: DELETE_ORDER
    if (cleanText.includes("batal") || cleanText.includes("cancel") || cleanText.includes("hapus pesanan") || cleanText.includes("hapus order")) {
      return {
        voice_response: `Oke bosku, pesanan untuk meja ${mejaNum} sudah dibatalkan atau dihapus secara offline sesuai instruksi.`,
        actions: [
          {
            type: "DELETE_ORDER",
            data: { meja: mejaNum }
          }
        ]
      };
    }

    // Case B: DELETE_INVENTORY
    if (cleanText.includes("hapus menu") || cleanText.includes("hilangkan menu") || cleanText.includes("delete menu")) {
      const matchedItems: any[] = [];
      for (const item of inventory) {
        if (cleanText.includes(item.name)) {
          matchedItems.push({ name: item.name });
        }
      }
      if (matchedItems.length > 0) {
        return {
          voice_response: `Siap bos! Menu ${matchedItems.map(i => i.name).join(", ")} sekarang sudah dihapus dari daftar menu persediaan.`,
          actions: [
            {
              type: "DELETE_INVENTORY",
              data: { items: matchedItems }
            }
          ]
        };
      }
    }

    // Case C: UPDATE_INVENTORY (Stok)
    if (cleanText.includes("stok") || cleanText.includes("tambah") || cleanText.includes("atur") || cleanText.includes("suplai")) {
      const matchedItems: any[] = [];
      const isAdd = cleanText.includes("tambah") || cleanText.includes("suplai");
      const isSubtract = cleanText.includes("kurang") || cleanText.includes("kurangi");
      const operation = isAdd ? "ADD" : (isSubtract ? "SUBTRACT" : "SET");

      for (const item of inventory) {
        if (cleanText.includes(item.name)) {
          const qty = getNumberFromTextAround(cleanText, item.name);
          matchedItems.push({
            name: item.name,
            qty: qty,
            operation: operation,
            category: item.category,
            price: item.price
          });
        }
      }

      if (matchedItems.length > 0) {
        const verb = operation === "ADD" ? "ditambahkan" : (operation === "SUBTRACT" ? "dikurangi" : "diatur");
        return {
          voice_response: `Siap bosku! Stok untuk ${matchedItems.map(i => `${i.name} sebanyak ${i.qty}`).join(", ")} berhasil ${verb} secara offline!`,
          actions: [
            {
              type: "UPDATE_INVENTORY",
              data: { items: matchedItems }
            }
          ]
        };
      }

      // Detect if registering a completely NEW menu item
      const newMenuMatch = cleanText.match(/(?:tambah menu baru|menu baru)\s+([a-zA-Z0-9\s]+?)\s+(?:harga|seharga)\s+(\d+k?|\w+)(?:\s+(?:stok|sebanyak|stoknya)\s+(\d+|\w+))?/i);
      if (newMenuMatch) {
        const name = newMenuMatch[1].trim();
        const priceStr = newMenuMatch[2];
        const qtyStr = newMenuMatch[3] || "10";

        let price = 10000;
        if (priceStr.endsWith("k")) {
          price = parseInt(priceStr, 10) * 1000;
        } else {
          const parsed = parseInt(priceStr, 10);
          price = isNaN(parsed) ? (numMap[priceStr] ? numMap[priceStr] : 10000) : parsed;
        }

        let qty = parseInt(qtyStr, 10);
        if (isNaN(qty)) {
          qty = numMap[qtyStr] !== undefined ? numMap[qtyStr] : 10;
        }

        let category = "makanan";
        const drinkSignals = ["es", "teh", "jus", "juz", "minum", "kopi", "susu", "fanta", "sprite", "boba"];
        const rawSignals = ["beras", "cabai", "cabe", "bawang", "bumbu", "minyak", "telur", "tepung"];
        if (drinkSignals.some(sig => name.includes(sig))) {
          category = "minuman";
        } else if (rawSignals.some(sig => name.includes(sig))) {
          category = "bahan";
        }

        return {
          voice_response: `Mantap bosku! Menu baru ${name} dengan stok awal ${qty} seharga ${price} rupiah berhasil terdaftar!`,
          actions: [
            {
              type: "UPDATE_INVENTORY",
              data: {
                items: [{
                  name: name,
                  qty: qty,
                  operation: "SET",
                  category: category,
                  price: price
                }]
              }
            }
          ]
        };
      }
    }

    // Case D: CHECK_STOK
    if (cleanText.includes("cek") || cleanText.includes("ada berapa") || cleanText.includes("berapa sisa") || cleanText.includes("stoknya berapa")) {
      const matchedItems: any[] = [];
      for (const item of inventory) {
        if (cleanText.includes(item.name)) {
          matchedItems.push(item);
        }
      }
      if (matchedItems.length > 0) {
        const responses = matchedItems.map(item => `stok ${item.name} ada ${item.qty} porsi`);
        return {
          voice_response: `Beres bos! Info stok terperinci: ${responses.join(", ")}.`,
          actions: [
            {
              type: "CHECK_STOK",
              data: {
                items: matchedItems.map(item => ({ name: item.name }))
              }
            }
          ]
        };
      }
    }

    // Case E: CREATE_ORDER (Default keyword-matching fallback)
    const orderItems: any[] = [];
    for (const item of inventory) {
      if (cleanText.includes(item.name)) {
        const qty = getNumberFromTextAround(cleanText, item.name);
        orderItems.push({
          name: item.name,
          qty: qty
        });
      }
    }

    if (orderItems.length > 0) {
      return {
        voice_response: `Beres bosku, pesanan meja ${mejaNum} berupa ${orderItems.map(i => `${i.name} x${i.qty}`).join(", ")} dicatat aman secara offline!`,
        actions: [
          {
            type: "CREATE_ORDER",
            data: {
              meja: mejaNum,
              items: orderItems
            }
          }
        ]
      };
    }

    // Default Fallback
    return {
      voice_response: `Halo bosku! Aku denger "${textCommand}", tapi bingung maksudnya. Coba sebutkan pesan atau stok sejelas-jelasnya, ya!`,
      actions: [{ type: "NONE" }]
    };
  }
}

startServer();
