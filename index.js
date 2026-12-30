const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json({ limit: '20mb' }));
app.use(express.static('public'));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});
async function pushLineMessage(to, text) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!token || !to) return;
  const targets = String(to).split(',').map(s => s.trim()).filter(Boolean);
  for (const target of targets) {
    try {
      await fetch('https://' + 'api.line.me/v2/bot/message/push', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          to: target,
          messages: [{ type: 'text', text: text }]
        })
      });
    } catch (err) {
      console.error('LINE Push Error:', err.message);
    }
  }
}

app.post('/api/webhook', async (req, res) => {
  res.sendStatus(200);
  const events = req.body.events || [];
  for (const ev of events) {
    if (ev.type === 'message' && ev.message.type === 'text') {
      const msg = ev.message.text.trim().toLowerCase();
      if (msg === 'id' || msg === 'groupid') {
        const targetId = ev.source.groupId || ev.source.roomId || ev.source.userId;
        const typeName = ev.source.groupId ? 'Group ID' : 'User ID';
        await pushLineMessage(targetId, `รหัส ${typeName} ของห้องนี้คือ:\n${targetId}`);
      }
    }
  }
});
const S = {
  Users: ['id','username','password','name','role'],
  People: ['id','name','lab'],
  Labs: ['id','name'],
  Rooms: ['id','name','floor','capacity','layouts','images'],
  Equipment: ['id','name'],
  Bookings: ['id','created','person','lab','phone','title','room','layout','startDate','startTime','endDate','endTime','equipment','attendees','status','approver','approvedAt','cancelReason','lineUserId']
};

const sessions = new Map();

function nowBangkok() {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  }).formatToParts(new Date());
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

async function getRows(n) {
  const res = await pool.query(`SELECT * FROM ${n.toLowerCase()}`);
  return res.rows.map(r => {
    const obj = {};
    S[n].forEach(k => obj[k] = (r[k] === null || r[k] === undefined) ? '' : String(r[k]));
    return obj;
  });
}

async function saveRow(n, o) {
  if (!o.id) o.id = crypto.randomUUID();
  const cols = S[n];
  const colNames = cols.map(c => `"${c}"`).join(', ');
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
  const updateSet = cols.filter(c => c !== 'id').map(c => `"${c}" = EXCLUDED."${c}"`).join(', ');
  const values = cols.map(k => {
    const val = o[k];
    if (['floor', 'capacity', 'attendees'].includes(k)) {
      return (val === '' || val === null || val === undefined) ? null : Number(val);
    }
    return (val === null || val === undefined) ? '' : String(val);
  });
  await pool.query(`INSERT INTO ${n.toLowerCase()} (${colNames}) VALUES (${placeholders}) ON CONFLICT (id) DO UPDATE SET ${updateSet}`, values);
  return o;
}

async function getUser(token) {
  const id = token && sessions.get(token);
  if (!id) return null;
  const res = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
  if (!res.rows.length) return null;
  const obj = {};
  S.Users.forEach(k => obj[k] = res.rows[0][k] == null ? '' : String(res.rows[0][k]));
  return obj;
}

async function needUser(token, roles) {
  const u = await getUser(token);
  if (!u || !roles.includes(u.role)) throw new Error('ไม่มีสิทธิ์ หรือหมดเวลาเข้าระบบ กรุณา Login ใหม่');
  return u;
}

async function checkBooking(b) {
  const date = /^\d{4}-\d\d-\d\d$/, time = /^\d\d:\d\d$/;
  if (!date.test(b.startDate) || !date.test(b.endDate) || !time.test(b.startTime) || !time.test(b.endTime) ||
      b.endDate < b.startDate || b.endTime <= b.startTime) throw new Error('วันหรือเวลาไม่ถูกต้อง');
  const bookings = await getRows('Bookings');
  const hit = bookings.find(x => x.id !== b.id && x.room === b.room && x.status !== 'cancelled' &&
    x.startDate <= b.endDate && x.endDate >= b.startDate && x.startTime < b.endTime && x.endTime > b.startTime);
  if (hit) throw new Error('ห้องนี้มีการจองซ้อนเวลา: ' + hit.title);
}

// จุดรับคำสั่ง API จากหน้าเว็บโดยตรง
app.post('/api/rpc/:fn', async (req, res) => {
  try {
    const fn = req.params.fn;
    const a = req.body.args || [];
    let result = null;

    if (fn === 'login') {
      const [username, password] = a;
      const uRes = await pool.query('SELECT * FROM users WHERE username = $1 AND password = $2', [username, String(password || '')]);
      if (!uRes.rows.length) throw new Error('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
      const token = crypto.randomUUID();
      sessions.set(token, uRes.rows[0].id);
      result = token;
    } 
    else if (fn === 'getData') {
      const [token] = a;
      const u = await getUser(token), now = nowBangkok();
      const bookings = (await getRows('Bookings')).map(b => {
        if (b.status === 'approved' && b.endDate + ' ' + b.endTime < now) b.status = 'done';
        if (!u) delete b.phone;
        return b;
      });
      result = {
        me: u ? { name: u.name, role: u.role } : null,
        bookings,
        people: await getRows('People'),
        labs: await getRows('Labs'),
        rooms: await getRows('Rooms'),
        equipment: await getRows('Equipment')
      };
    } 
        else if (fn === 'createBooking') {
      const [f] = a;
      const personName = String(f.person || '').trim();
      if (!personName) throw new Error('กรุณาระบุชื่อ-สกุลผู้ขอจอง');
      const people = await getRows('People');
      const labs = await getRows('Labs');
      const rooms = await getRows('Rooms');
      if (!labs.some(l => l.name === f.lab)) throw new Error('กรุณาเลือกห้องปฏิบัติการจากรายการ');
      const room = rooms.find(r => r.name === f.room);
      if (!room) throw new Error('กรุณาเลือกห้องประชุมจากรายการ');
      if (room.layouts && !f.layout) throw new Error('กรุณาเลือกรูปแบบการจัดห้อง');
      if (!String(f.title || '').trim()) throw new Error('กรุณาระบุหัวข้อการประชุม');
      
      // หากยังไม่มีชื่อผู้จองในระบบ ให้บันทึกเพิ่มลงตาราง people อัตโนมัติ
      if (!people.some(p => p.name === personName)) {
        await saveRow('People', { id: '', name: personName, lab: f.lab });
      }
      
      const b = Object.assign({}, f, { id: '', person: personName, created: nowBangkok(), status: 'pending', approver: '', approvedAt: '', cancelReason: '' });
      await checkBooking(b);
      await saveRow('Bookings', b);
  const groupId = process.env.LINE_GROUP_ID;
      if (groupId) {
        const appUrl = "https://" + "meeting-system-6ae8" + "." + "onrender" + "." + "com";
        const msg = `🔔 มีคำขอจองห้องประชุมใหม่\n` +
                    `📌 หัวข้อ: ${b.title}\n` +
                    `🏢 ห้อง: ${b.room}\n` +
                    `📅 วันที่: ${b.startDate} ถึง ${b.endDate}\n` +
                    `⏰ เวลา: ${b.startTime} - ${b.endTime} น.\n` +
                    `👤 ผู้ขอจอง: ${b.person} (${b.lab})\n` +
                    `🔗 ตรวจสอบ/อนุมัติ: ${appUrl}`;
        await pushLineMessage(groupId, msg);}
      if (b.lineUserId) {
        const userMsg = `📩 ระบบได้รับคำขอจองห้องประชุมของคุณเรียบร้อยแล้ว (อยู่ระหว่างรออนุมัติ)\n` +
                        `📌 หัวข้อ: ${b.title}\n` +
                        `🏢 ห้อง: ${b.room}\n` +
                        `📅 วันที่: ${b.startDate} ถึง ${b.endDate}\n` +
                        `⏰ เวลา: ${b.startTime} - ${b.endTime} น.`;
        await pushLineMessage(b.lineUserId, userMsg);
      }
    }
    else if (fn === 'setStatus') {
      const [token, id, status, reasonRaw] = a;
      const u = await needUser(token, ['admin', 'approver']);
      if (!['approved', 'cancelled'].includes(status)) throw new Error('สถานะไม่ถูกต้อง');
      const reason = status === 'cancelled' ? String(reasonRaw || '').trim() : '';
      if (status === 'cancelled' && !reason) throw new Error('กรุณาระบุเหตุผลที่ยกเลิก');
      const bookings = await getRows('Bookings');
      const b = bookings.find(x => x.id === id);
      if (!b) throw new Error('ไม่พบรายการ');
      if (status === 'approved') await checkBooking(b);
      await saveRow('Bookings', Object.assign(b, { status, approver: u.name, approvedAt: nowBangkok(), cancelReason: reason }));
          const groupId = process.env.LINE_GROUP_ID;
      if (groupId) {
        const icon = status === 'approved' ? '✅ อนุมัติการจองแล้ว' : '❌ ยกเลิกการจองแล้ว';
        const msg = `${icon}\n` +
                    `📌 หัวข้อ: ${b.title}\n` +
                    `🏢 ห้อง: ${b.room}\n` +
                    `📅 วันที่: ${b.startDate} (${b.startTime}-${b.endTime} น.)\n` +
                    `👤 ผู้ขอจอง: ${b.person}\n` +
                    `✍️ โดย: ${u.name}` +
                    (reason ? `\n💬 เหตุผล: ${reason}` : '');
        await pushLineMessage(groupId, msg);
      }
            if (b.lineUserId) {
        const icon = status === 'approved' ? '✅ คำขอจองห้องประชุมของคุณได้รับการอนุมัติแล้ว' : '❌ คำขอจองห้องประชุมของคุณถูกยกเลิก';
        const userMsg = `${icon}\n` +
                        `📌 หัวข้อ: ${b.title}\n` +
                        `🏢 ห้อง: ${b.room}\n` +
                        `📅 วันที่: ${b.startDate} (${b.startTime}-${b.endTime} น.)\n` +
                        `✍️ ผู้อนุมัติ: ${u.name}` +
                        (reason ? `\n💬 เหตุผลที่ยกเลิก: ${reason}` : '');
        await pushLineMessage(b.lineUserId, userMsg);
      }
    } 
    else if (fn === 'adminList') {
      const [token, n] = a;
      await needUser(token, ['admin']);
      if (!S[n]) throw new Error('ไม่พบตาราง');
      result = { cols: S[n], rows: await getRows(n) };
    } 
    else if (fn === 'adminSave') {
      const [token, n, o] = a;
      const me = await needUser(token, n === 'Bookings' ? ['admin', 'approver'] : ['admin']);
      if (!S[n]) throw new Error('ไม่พบตาราง');
      const rows = await getRows(n);
      const old = rows.find(r => r.id === o.id);
      if (n === 'Users') {
        if (!o.username || rows.some(r => r.username === o.username && r.id !== o.id)) throw new Error('ชื่อผู้ใช้ว่างหรือซ้ำ');
        if (o.id === me.id && o.role !== 'admin') throw new Error('ลดสิทธิ์ตัวเองไม่ได้');
        if (!o.password && !old) throw new Error('กรุณาตั้งรหัสผ่าน');
        o.password = o.password || old.password;
      }
      if (n === 'Bookings' && o.status !== 'cancelled') await checkBooking(o);
      if (n === 'Bookings' && o.status === 'cancelled' && !String(o.cancelReason || '').trim()) throw new Error('กรุณาระบุเหตุผลที่ยกเลิก');
      await saveRow(n, o);
      if (n === 'Rooms' && old && old.name !== o.name) {
        await pool.query('UPDATE bookings SET room = $1 WHERE room = $2', [o.name, old.name]);
      }
    } 
    else if (fn === 'adminDelete') {
      const [token, n, id] = a;
      const me = await needUser(token, n === 'Bookings' ? ['admin', 'approver'] : ['admin']);
      if (!S[n] || (n === 'Users' && id === me.id)) throw new Error('ลบรายการนี้ไม่ได้');
      await pool.query(`DELETE FROM ${n.toLowerCase()} WHERE id = $1`, [id]);
    }  
    else if (fn === 'uploadImage') {
      const [token, dataUrl] = a;
      await needUser(token, ['admin']);
      if (!String(dataUrl).startsWith('data:image/')) throw new Error('รองรับเฉพาะไฟล์รูปภาพ');
      result = dataUrl; // เก็บเป็น Data URL ลงฐานข้อมูลโดยตรง ไม่ต้องพึ่ง Google Drive
    } 
    else {
      throw new Error('ไม่พบคำสั่ง: ' + fn);
    }

    res.json({ success: true, result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// เผื่อกรณีลิงก์ Apps Script เก่ายังยิงมาที่ /api/query จะได้ไม่พัง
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
app.listen(PORT, () => console.log('Meeting System Ready on port ' + PORT));
