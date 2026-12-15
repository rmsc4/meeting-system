const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const app = express();

app.use(cors());
app.use(express.json());

// เชื่อมต่อฐานข้อมูล Neon
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// จุดรับคำสั่ง SQL จาก Google Apps Script
app.post('/api/query', async (req, res) => {
  try {
    const { query, params } = req.body;
    const result = await pool.query(query, params || []);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('API Ready'));
