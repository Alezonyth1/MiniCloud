require('dotenv').config();
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const path = require('path');
const axios = require('axios');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const MAX_STORAGE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_FILE_BYTES = Number(process.env.MAX_FILE_BYTES) || 50 * 1024 * 1024;
const ALLOW_LEGACY_AUTH = process.env.ALLOW_LEGACY_AUTH !== 'false';
const IV_LENGTH = 16;

if (!process.env.ENCRYPTION_SECRET || !process.env.ENCRYPTION_SALT) {
    console.error('ENCRYPTION_SECRET dan ENCRYPTION_SALT wajib diisi di .env');
    process.exit(1);
}

const ENCRYPTION_KEY = crypto.scryptSync(
    process.env.ENCRYPTION_SECRET,
    process.env.ENCRYPTION_SALT,
    32
);

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE_BYTES, files: 1 }
});

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, '../public')));

const UPLOADS_DIR = path.join(__dirname, '../uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

let clients = [];
let otpStorage = {};
const otpCooldown = new Map();

const DB_FILE = path.join(__dirname, '../db.json');

const readDB = () => {
    if (!fs.existsSync(DB_FILE)) return { users: [], files: [], shares: [] };
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (!Array.isArray(db.users)) db.users = [];
    if (!Array.isArray(db.files)) db.files = [];
    if (!Array.isArray(db.shares)) db.shares = [];
    return db;
};

const writeDB = (db) => {
    const tmp = `${DB_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DB_FILE);
};

const safeEqual = (a, b) => {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
};

const getFilePath = (file) => path.join(UPLOADS_DIR, `${file.id}.enc`);

const publicFile = (file) => ({
    id: file.id,
    name: file.name,
    owner: file.owner,
    size: file.size,
    uploadDate: file.uploadDate
});

const requireUser = (req, res, next) => {
    const token =
        req.headers['x-session-token'] ||
        req.query.sessionToken ||
        (req.body && req.body.sessionToken);

    const username =
        req.headers['x-username'] ||
        req.query.username ||
        (req.body && (req.body.username || req.body.ownerUsername));

    if (!username) {
        return res.status(401).json({ success: false, message: 'Unauthorized.' });
    }

    const db = readDB();
    const user = db.users.find(u => u.username === username);
    if (!user) {
        return res.status(401).json({ success: false, message: 'Unauthorized.' });
    }

    if (token) {
        if (!user.sessionToken || !safeEqual(user.sessionToken, token)) {
            return res.status(401).json({ success: false, message: 'Unauthorized.' });
        }
        req.authUser = user;
        return next();
    }

    if (ALLOW_LEGACY_AUTH) {
        req.authUser = user;
        return next();
    }

    return res.status(401).json({ success: false, message: 'Unauthorized.' });
};

const canRequestOtp = (email) => {
    const now = Date.now();
    const last = otpCooldown.get(email) || 0;
    if (now - last < 60000) return false;
    otpCooldown.set(email, now);
    return true;
};

const generateOtp = () => crypto.randomInt(100000, 1000000).toString();

async function sendBrevoEmail(emailTujuan, kodeOtp, subject) {
    const senderEmail = process.env.BREVO_SENDER_EMAIL;
    if (!senderEmail) throw new Error('BREVO_SENDER_EMAIL belum diset');

    const url = 'https://api.brevo.com/v3/smtp/email';
    const payload = {
        sender: { name: 'MiniCloud Admin', email: senderEmail },
        to: [{ email: emailTujuan }],
        subject,
        htmlContent: `<h2>Verifikasi Akun</h2><p>Kode OTP Anda adalah: <strong>${kodeOtp}</strong></p>`
    };

    try {
        await axios.post(url, payload, {
            family: 4,
            headers: {
                'api-key': process.env.BREVO_API_KEY,
                'Content-Type': 'application/json'
            }
        });
        console.log('SUKSES: Email terkirim via Axios!');
    } catch (error) {
        console.error('--- DEBUG BREVO ERROR ---');
        if (error.response) {
            console.error('Status:', error.response.status);
            console.error('Respon Data:', JSON.stringify(error.response.data, null, 2));
        } else if (error.request) {
            console.error('Tidak ada respon dari server Brevo');
        } else {
            console.error('Error Message:', error.message);
        }
        console.error('-------------------------');
        throw error;
    }
}

const sendDecryptedFile = (filePath, fileName, res) => {
    try {
        const iv = Buffer.alloc(IV_LENGTH);
        const fd = fs.openSync(filePath, 'r');
        try {
            const bytesRead = fs.readSync(fd, iv, 0, IV_LENGTH, 0);
            if (bytesRead !== IV_LENGTH) throw new Error('File terenkripsi tidak valid.');
        } finally {
            fs.closeSync(fd);
        }

        const decipher = crypto.createDecipheriv('aes-256-cbc', ENCRYPTION_KEY, iv);
        const safeName = String(fileName || 'download').replace(/["\r\n]/g, '_');

        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);

        const readStream = fs.createReadStream(filePath, { start: IV_LENGTH });
        readStream.on('error', (err) => {
            console.error('download stream error:', err);
            res.destroy(err);
        });
        decipher.on('error', (err) => {
            console.error('decrypt error:', err);
            res.destroy(err);
        });

        readStream.pipe(decipher).pipe(res);
    } catch (err) {
        console.error('download error:', err);
        if (!res.headersSent) res.status(500).send('Gagal mendekripsi atau mengunduh.');
        else res.destroy(err);
    }
};

app.get('/api/stream', requireUser, (req, res) => {
    const username = req.authUser.username;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const newClient = { id: Date.now(), username, res };
    clients.push(newClient);

    const heartbeat = setInterval(() => res.write(':\n\n'), 25000);

    req.on('close', () => {
        clearInterval(heartbeat);
        clients = clients.filter(c => c.id !== newClient.id);
    });
});

app.post('/api/login', async (req, res) => {
    try {
        const { username, password } = req.body || {};
        if (!username || !password) {
            return res.status(400).json({ success: false, message: 'Username dan password wajib diisi.' });
        }

        const db = readDB();
        const user = db.users.find(u => u.username === username);
        if (!user) {
            return res.status(400).json({ success: false, message: 'Username atau password salah.' });
        }

        const validPass = await bcrypt.compare(password, user.password);
        if (!validPass) {
            return res.status(400).json({ success: false, message: 'Username atau password salah.' });
        }

        const sessionToken = crypto.randomBytes(16).toString('hex');
        user.sessionToken = sessionToken;
        writeDB(db);

        res.json({
            success: true,
            user: { username: user.username, email: user.email },
            sessionToken
        });
    } catch (err) {
        console.error('login error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

app.post('/api/session-check', (req, res) => {
    const { username, sessionToken } = req.body || {};
    if (!username || !sessionToken) return res.json({ valid: false });

    const db = readDB();
    const user = db.users.find(u => u.username === username);
    res.json({ valid: !!(user && user.sessionToken && safeEqual(user.sessionToken, sessionToken)) });
});

app.post('/api/request-register-otp', async (req, res) => {
    const { username, email } = req.body || {};
    if (!username || !email) {
        return res.status(400).json({ success: false, message: 'Username dan email wajib diisi.' });
    }
    if (!canRequestOtp(email)) {
        return res.status(429).json({ success: false, message: 'Tunggu 1 menit sebelum meminta OTP lagi.' });
    }

    let db = readDB();
    if (db.users.find(u => u.username === username)) {
        return res.status(400).json({ success: false, message: 'Username sudah digunakan.' });
    }
    if (db.users.find(u => u.email === email)) {
        return res.status(400).json({ success: false, message: 'Email sudah terdaftar.' });
    }

    const otp = generateOtp();
    otpStorage[email] = { otp, type: 'register', expires: Date.now() + 5 * 60000, attempts: 0 };

    try {
        await sendBrevoEmail(email, otp, 'Kode OTP Registrasi MiniCloud');
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Gagal mengirim email OTP.' });
    }
});

app.post('/api/verify-register', async (req, res) => {
    const { email, otp, username, password } = req.body || {};
    if (!email || !otp || !username || !password) {
        return res.status(400).json({ success: false, message: 'Data tidak lengkap.' });
    }

    const storedData = otpStorage[email];
    if (!storedData || storedData.type !== 'register' || Date.now() > storedData.expires) {
        return res.status(400).json({ success: false, message: 'OTP tidak valid atau kadaluarsa.' });
    }

    storedData.attempts = (storedData.attempts || 0) + 1;
    if (storedData.attempts > 5) {
        delete otpStorage[email];
        return res.status(429).json({ success: false, message: 'Terlalu banyak percobaan OTP.' });
    }

    if (!safeEqual(storedData.otp, String(otp))) {
        return res.status(400).json({ success: false, message: 'OTP tidak valid atau kadaluarsa.' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    let db = readDB();

    if (db.users.find(u => u.username === username)) {
        return res.status(400).json({ success: false, message: 'Username sudah digunakan.' });
    }
    if (db.users.find(u => u.email === email)) {
        return res.status(400).json({ success: false, message: 'Email sudah terdaftar.' });
    }

    db.users.push({ username, email, password: hashedPassword, joinedAt: new Date().toISOString() });
    writeDB(db);
    delete otpStorage[email];

    res.json({ success: true, message: 'Pendaftaran berhasil. Silakan login.' });
});

app.post('/api/request-reset-otp', async (req, res) => {
    const { email } = req.body || {};
    if (!email) return res.status(400).json({ success: false, message: 'Email wajib diisi.' });
    if (!canRequestOtp(email)) {
        return res.status(429).json({ success: false, message: 'Tunggu 1 menit sebelum meminta OTP lagi.' });
    }

    let db = readDB();
    if (!db.users.find(u => u.email === email)) {
        return res.status(400).json({ success: false, message: 'Email tidak ditemukan.' });
    }

    const otp = generateOtp();
    otpStorage[email] = { otp, type: 'reset', expires: Date.now() + 5 * 60000, attempts: 0 };

    try {
        await sendBrevoEmail(email, otp, 'Kode OTP Reset Password MiniCloud');
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Gagal mengirim email OTP.' });
    }
});

app.post('/api/reset-password', async (req, res) => {
    const { email, otp, newPassword } = req.body || {};
    if (!email || !otp || !newPassword) {
        return res.status(400).json({ success: false, message: 'Data tidak lengkap.' });
    }

    const storedData = otpStorage[email];
    if (!storedData || storedData.type !== 'reset' || Date.now() > storedData.expires) {
        return res.status(400).json({ success: false, message: 'OTP tidak valid atau kadaluarsa.' });
    }

    storedData.attempts = (storedData.attempts || 0) + 1;
    if (storedData.attempts > 5) {
        delete otpStorage[email];
        return res.status(429).json({ success: false, message: 'Terlalu banyak percobaan OTP.' });
    }

    if (!safeEqual(storedData.otp, String(otp))) {
        return res.status(400).json({ success: false, message: 'OTP tidak valid atau kadaluarsa.' });
    }

    let db = readDB();
    const userIndex = db.users.findIndex(u => u.email === email);
    if (userIndex === -1) {
        return res.status(400).json({ success: false, message: 'Email tidak ditemukan.' });
    }

    db.users[userIndex].password = await bcrypt.hash(newPassword, 10);
    writeDB(db);
    delete otpStorage[email];

    res.json({ success: true, message: 'Password berhasil diubah. Silakan login.' });
});

app.get('/api/files', requireUser, (req, res) => {
    const db = readDB();
    const userFiles = db.files
        .filter(f => f.owner === req.authUser.username)
        .map(publicFile);
    res.json(userFiles);
});

app.get('/api/shared-files', requireUser, (req, res) => {
    const db = readDB();
    const userShared = db.shares.filter(s => s.target === req.authUser.username);
    res.json(userShared);
});

app.post('/api/upload', upload.single('file'), requireUser, (req, res) => {
    const username = req.authUser.username;
    const file = req.file;
    if (!file) return res.status(400).json({ success: false, message: 'Tidak ada file.' });

    let db = readDB();
    const currentSize = db.files
        .filter(f => f.owner === username)
        .reduce((acc, f) => acc + f.size, 0);

    if (currentSize + file.size > MAX_STORAGE_BYTES) {
        return res.status(400).json({ success: false, message: 'Penyimpanan penuh!' });
    }

    try {
        const iv = crypto.randomBytes(IV_LENGTH);
        const cipher = crypto.createCipheriv('aes-256-cbc', ENCRYPTION_KEY, iv);
        const encryptedData = Buffer.concat([cipher.update(file.buffer), cipher.final()]);
        const finalBuffer = Buffer.concat([iv, encryptedData]);

        const fileId = crypto.randomBytes(8).toString('hex');
        const filePath = getFilePath({ id: fileId });
        fs.writeFileSync(filePath, finalBuffer);

        const newFile = {
            id: fileId,
            name: path.basename(file.originalname).replace(/["\r\n]/g, '_'),
            owner: username,
            size: file.size,
            uploadDate: new Date().toISOString()
        };

        db.files.push(newFile);
        writeDB(db);

        res.json({ success: true, file: publicFile(newFile) });
    } catch (error) {
        console.error('upload error:', error);
        res.status(500).json({ success: false, message: 'Gagal mengunggah file.' });
    }
});

app.delete('/api/files/:id', requireUser, (req, res) => {
    const { id } = req.params;
    const username = req.authUser.username;
    let db = readDB();

    const fileIndex = db.files.findIndex(f => f.id === id && f.owner === username);
    if (fileIndex === -1) {
        return res.status(404).json({ success: false, message: 'File tidak ditemukan.' });
    }

    const file = db.files[fileIndex];
    const filePath = getFilePath(file);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);

    db.files.splice(fileIndex, 1);
    db.shares = db.shares.filter(s => s.fileId !== id);
    writeDB(db);

    res.json({ success: true });
});

app.get('/api/download/:id', requireUser, (req, res) => {
    const { id } = req.params;
    const username = req.authUser.username;
    const db = readDB();
    const file = db.files.find(f => f.id === id && f.owner === username);

    if (!file) return res.status(404).send('File tidak ditemukan.');
    const filePath = getFilePath(file);
    if (!fs.existsSync(filePath)) return res.status(404).send('File tidak ditemukan.');

    sendDecryptedFile(filePath, file.name, res);
});

app.get('/api/download-shared/:id', requireUser, (req, res) => {
    const { id } = req.params;
    const username = req.authUser.username;
    const db = readDB();
    const shared = db.shares.find(s => s.id === id && s.target === username);

    if (!shared) return res.status(404).send('File share tidak ditemukan.');
    const file = db.files.find(f => f.id === shared.fileId);
    if (!file) return res.status(404).send('File asli tidak ditemukan.');

    const filePath = getFilePath(file);
    if (!fs.existsSync(filePath)) return res.status(404).send('File asli tidak ditemukan.');

    sendDecryptedFile(filePath, file.name, res);
});

app.post('/api/share', requireUser, (req, res) => {
    const { fileId, targetUsername } = req.body || {};
    const ownerUsername = req.authUser.username;

    if (!fileId || !targetUsername) {
        return res.status(400).json({ success: false, message: 'Data tidak lengkap.' });
    }
    if (targetUsername === ownerUsername) {
        return res.status(400).json({ success: false, message: 'Tidak bisa share ke diri sendiri.' });
    }

    let db = readDB();
    const file = db.files.find(f => f.id === fileId && f.owner === ownerUsername);
    const targetUser = db.users.find(u => u.username === targetUsername);

    if (!file) return res.status(400).json({ success: false, message: 'File tidak ditemukan.' });
    if (!targetUser) return res.status(400).json({ success: false, message: 'Username tujuan tidak ditemukan.' });

    const alreadyShared = db.shares.find(s => s.fileId === fileId && s.target === targetUsername);
    if (alreadyShared) {
        return res.status(400).json({ success: false, message: 'File sudah dibagikan.' });
    }

    const newShare = {
        id: crypto.randomBytes(8).toString('hex'),
        fileId: file.id,
        name: file.name,
        owner: ownerUsername,
        target: targetUsername,
        size: file.size,
        sharedAt: new Date().toISOString()
    };

    db.shares.push(newShare);
    writeDB(db);

    const targetClients = clients.filter(c => c.username === targetUsername);
    targetClients.forEach(client => {
        client.res.write(`data: ${JSON.stringify({ type: 'NEW_SHARE', file: newShare })}\n\n`);
    });

    res.json({ success: true });
});

app.use((err, req, res, next) => {
    if (err && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ success: false, message: 'File terlalu besar.' });
    }
    console.error('Unhandled error:', err);
    if (res.headersSent) return next(err);
    res.status(500).json({ success: false, message: 'Server error' });
});

console.log(`Legacy auth: ${ALLOW_LEGACY_AUTH ? 'ON (username-only allowed)' : 'OFF (sessionToken required)'}`);
app.listen(PORT, () => console.log(`Server berjalan di port ${PORT}`));
