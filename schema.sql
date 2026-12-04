-- Olì — réservations (Cloudflare D1)
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tables (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  zone TEXT NOT NULL DEFAULT 'salle',      -- salle | terrasse | comptoir
  seats INTEGER NOT NULL DEFAULT 2,
  x REAL NOT NULL DEFAULT 0, y REAL NOT NULL DEFAULT 0,
  w REAL NOT NULL DEFAULT 60, h REAL NOT NULL DEFAULT 60,
  shape TEXT NOT NULL DEFAULT 'rect',       -- rect | round
  rot REAL NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  token TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  date TEXT NOT NULL,                       -- YYYY-MM-DD (jour de service)
  start_min INTEGER NOT NULL,               -- minutes depuis minuit (peut dépasser 1440)
  duration INTEGER NOT NULL,
  party INTEGER NOT NULL,
  zone TEXT NOT NULL DEFAULT 'salle',
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  note TEXT,
  staff_note TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed', -- confirmed | seated | done | noshow | cancelled
  source TEXT NOT NULL DEFAULT 'web',       -- web | phone | walkin | admin
  table_ids TEXT NOT NULL DEFAULT '[]',
  newsletter INTEGER NOT NULL DEFAULT 0,
  reminder_sent INTEGER NOT NULL DEFAULT 0,
  created_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_res_date ON reservations(date, status);
CREATE INDEX IF NOT EXISTS idx_res_email ON reservations(email);

-- Plan de salle d'après le plan V2 des archis (modifiable dans l'admin)
INSERT OR IGNORE INTO tables (id,label,zone,seats,x,y,w,h,shape,rot,sort) VALUES
 ('B1','B1','salle',2, 30, 30, 90,70,'rect',0,1),
 ('B2','B2','salle',2,130, 30, 90,70,'rect',0,2),
 ('B3','B3','salle',2,250, 30, 90,70,'rect',0,3),
 ('B4','B4','salle',2,350, 30, 90,70,'rect',0,4),
 ('C1','Comptoir','comptoir',6,300,240,300,70,'rect',-25,5),
 ('B5','B5','salle',2,610, 30, 90,70,'rect',0,6),
 ('B6','B6','salle',2,710, 30, 90,70,'rect',0,7),
 ('B7','B7','salle',3,810, 30,120,70,'rect',0,8),
 ('E1','E1','salle',4,640,330, 90,110,'rect',0,9),
 ('E2','E2','salle',4,800,330, 90,110,'rect',0,10),
 ('T1','T1','terrasse',2, 40,400, 90,90,'round',0,20),
 ('T2','T2','terrasse',2,220,400, 90,90,'round',0,21),
 ('T3','T3','terrasse',2,400,400, 90,90,'round',0,22),
 ('T4','T4','terrasse',2,580,400, 90,90,'round',0,23),
 ('T5','T5','terrasse',2,760,400, 90,90,'round',0,24),
 ('T6','T6','terrasse',4, 30,600,130,90,'rect',0,25),
 ('T7','T7','terrasse',4,210,600,130,90,'rect',0,26),
 ('T8','T8','terrasse',4,390,600,130,90,'rect',0,27),
 ('T9','T9','terrasse',4,570,600,130,90,'rect',0,28),
 ('T10','T10','terrasse',4,750,600,130,90,'rect',0,29);
