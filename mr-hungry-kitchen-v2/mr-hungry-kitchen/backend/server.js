const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');
const net = require('net');
const mysql = require('mysql2');

if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(path.join(__dirname, '.env'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

const app = express();
const ORDER_QR_TTL_MS = 30 * 60 * 1000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const activeSessions = new Map();
let orderPaymentsTableReady = false;
let loyaltyStorageReady = false;
app.use(cors());
// 15mb payload limit so Base64 images upload smoothly
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ limit: '15mb', extended: true }));

const createSessionToken = (userId) => {
  const now = Date.now();
  for (const [token, session] of activeSessions) {
    if (session.expiresAt <= now) activeSessions.delete(token);
  }

  const token = crypto.randomBytes(32).toString('hex');
  activeSessions.set(token, {
    userId: String(userId),
    expiresAt: now + SESSION_TTL_MS
  });
  return token;
};

const getSessionUserId = (req) => {
  const authorization = req.get('authorization') || '';
  const match = authorization.match(/^Bearer ([a-f0-9]{64})$/i);
  if (!match) return null;

  const session = activeSessions.get(match[1]);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    activeSessions.delete(match[1]);
    return null;
  }
  return session.userId;
};

const createRouteError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

function isLoopbackHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '::1' || host === '127.0.0.1';
}

function isPrivateLanHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host.endsWith('.local')) return true;

  if (net.isIP(host) === 4) {
    const [first, second] = host.split('.').map(Number);
    return first === 10 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168);
  }

  return net.isIP(host) === 6 && (/^f[cd]/i.test(host) || /^fe80:/i.test(host));
}

async function createXenditInvoice(orderCode, amount, items, requestOrigin) {
  const secretKey = process.env.XENDIT_SECRET_KEY;
  if (!secretKey) {
    throw createRouteError(503, 'Online payments are not configured on the server.');
  }

  const requestBody = {
    external_id: orderCode,
    amount,
    currency: 'PHP',
    description: `Mr Hungry Kitchen order ${orderCode}`,
    invoice_duration: Math.floor(ORDER_QR_TTL_MS / 1000),
    items: items.map((item) => ({
      name: String(item.name || 'Menu item').trim().slice(0, 255),
      quantity: item.quantity,
      price: item.price,
      category: String(item.category || 'FOOD').trim().slice(0, 255) || 'FOOD'
    }))
  };

  const configuredFrontendUrl = String(requestOrigin || process.env.FRONTEND_URL || '').trim();
  if (!configuredFrontendUrl) {
    throw createRouteError(503, 'The customer return address is unavailable. Set FRONTEND_URL and try again.');
  }
  let frontendUrl;
  try {
    frontendUrl = new URL(configuredFrontendUrl);
  } catch (error) {
    throw createRouteError(503, 'FRONTEND_URL must be a valid web address.');
  }

  const isLocalHttpUrl = frontendUrl.protocol === 'http:' &&
    (isLoopbackHost(frontendUrl.hostname) || isPrivateLanHost(frontendUrl.hostname));
  if (frontendUrl.protocol !== 'https:' && !isLocalHttpUrl) {
    throw createRouteError(503, 'FRONTEND_URL must use HTTPS except for localhost or private-network development.');
  }

  const createReturnUrl = (result) => {
    const returnUrl = new URL('/customer', frontendUrl);
    returnUrl.searchParams.set('payment_return', result);
    returnUrl.searchParams.set('order_code', orderCode);
    return returnUrl.toString();
  };

  requestBody.success_redirect_url = createReturnUrl('success');
  requestBody.failure_redirect_url = createReturnUrl('cancelled');

  let response;
  try {
    response = await fetch('https://api.xendit.co/v2/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(15000)
    });
  } catch (error) {
    console.error('Xendit invoice request failed:', error.message);
    throw createRouteError(502, 'Could not connect to Xendit. Please try again.');
  }

  let responseBody = {};
  try {
    responseBody = await response.json();
  } catch (error) {
    console.error('Xendit returned an unreadable session response:', error.message);
  }

  if (!response.ok || !responseBody.id || !responseBody.invoice_url ||
      String(responseBody.external_id || '') !== orderCode) {
    console.error('Xendit invoice creation failed:', {
      status: response.status,
      code: responseBody.error_code || responseBody.code || 'UNKNOWN',
      message: typeof responseBody.message === 'string' ? responseBody.message.slice(0, 500) : undefined
    });
    throw createRouteError(502, 'Xendit could not create the invoice. Please check the server log and try again.');
  }

  return responseBody;
}

// Database Connection
const dbConfig = {
  host: process.env.DB_HOST || process.env.MYSQLHOST || 'localhost',
  port: Number(process.env.DB_PORT || process.env.MYSQLPORT || 3306),
  user: process.env.DB_USER || process.env.MYSQLUSER || 'root',
  password: process.env.DB_PASSWORD || process.env.MYSQLPASSWORD || '',
  database: process.env.DB_NAME || process.env.MYSQLDATABASE || 'mr_hungry_db'
};
const db = mysql.createConnection(dbConfig);
const loyaltyPool = mysql.createPool({ ...dbConfig, connectionLimit: 4 });

async function addColumnIfMissing(table, column, definition) {
  try {
    await db.promise().query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    return true;
  } catch (error) {
    if (error.code !== 'ER_DUP_FIELDNAME') throw error;
    return false;
  }
}

async function initializeLoyaltySchema() {
  await addColumnIfMissing('products', 'points_earned', 'INT UNSIGNED NOT NULL DEFAULT 0');
  await addColumnIfMissing('products', 'points_cost', 'DECIMAL(12, 2) UNSIGNED NOT NULL DEFAULT 0.00');
  await db.promise().query(
    'ALTER TABLE products MODIFY points_cost DECIMAL(12, 2) UNSIGNED NOT NULL DEFAULT 0.00'
  );
  const eligibilityColumnAdded = await addColumnIfMissing(
    'products',
    'is_points_eligible',
    'TINYINT(1) NOT NULL DEFAULT 0'
  );
  if (eligibilityColumnAdded) {
    await db.promise().query(
      'UPDATE products SET is_points_eligible = 1 WHERE points_earned > 0'
    );
  }
  await addColumnIfMissing('orders', 'customer_id', 'INT NULL');
  await addColumnIfMissing('orders', 'completed_at', 'DATETIME NULL');
  await db.promise().query(
    "UPDATE orders SET completed_at = created_at WHERE UPPER(status) = 'COMPLETED' AND completed_at IS NULL"
  );
  await db.promise().query(`
    CREATE TABLE IF NOT EXISTS loyalty_settings (
      settings_id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
      earn_percentage DECIMAL(5, 2) NOT NULL DEFAULT 10.00,
      apply_to_all_items TINYINT(1) NOT NULL DEFAULT 1,
      milestone_goals VARCHAR(1024) NOT NULL DEFAULT '[5,10]',
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB
  `);
  await addColumnIfMissing(
    'loyalty_settings',
    'milestone_goals',
    "VARCHAR(1024) NOT NULL DEFAULT '[5,10]'"
  );
  await db.promise().query(
    'INSERT IGNORE INTO loyalty_settings (settings_id, earn_percentage, apply_to_all_items, milestone_goals) VALUES (1, 10.00, 1, ?)',
    [JSON.stringify([5, 10])]
  );
  await db.promise().query(`
    CREATE TABLE IF NOT EXISTS customer_loyalty_balances (
      user_id INT NOT NULL PRIMARY KEY,
      points_balance DECIMAL(12, 2) UNSIGNED NOT NULL DEFAULT 0.00,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB
  `);
  await db.promise().query(
    'ALTER TABLE customer_loyalty_balances MODIFY points_balance DECIMAL(12, 2) UNSIGNED NOT NULL DEFAULT 0.00'
  );
  await db.promise().query(`
    CREATE TABLE IF NOT EXISTS customer_loyalty_transactions (
      transaction_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      order_id INT NOT NULL,
      transaction_type ENUM('EARN', 'REDEEM') NOT NULL,
      points DECIMAL(12, 2) UNSIGNED NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_loyalty_order_type (order_id, transaction_type),
      KEY idx_loyalty_user_created (user_id, created_at)
    ) ENGINE=InnoDB
  `);
  await db.promise().query(
    'ALTER TABLE customer_loyalty_transactions MODIFY points DECIMAL(12, 2) UNSIGNED NOT NULL'
  );
  await db.promise().query(`
    CREATE TABLE IF NOT EXISTS order_stats_history (
      id VARCHAR(96) NOT NULL PRIMARY KEY,
      started_at BIGINT NULL,
      ended_at BIGINT NOT NULL,
      total_orders INT UNSIGNED NOT NULL,
      total_items_sold INT UNSIGNED NOT NULL,
      income_received DECIMAL(14, 2) UNSIGNED NOT NULL,
      items_json LONGTEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_sales_history_ended_at (ended_at)
    ) ENGINE=InnoDB
  `);
  await db.promise().query(`
    CREATE TABLE IF NOT EXISTS order_stats_state (
      state_id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
      last_reset_timestamp BIGINT UNSIGNED NOT NULL DEFAULT 0
    ) ENGINE=InnoDB
  `);
  const [legacySalesHistoryTables] = await db.promise().query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = 'admin_sales_history'`
  );
  if (legacySalesHistoryTables.length > 0) {
    await db.promise().query(`
      INSERT IGNORE INTO order_stats_history
        (id, started_at, ended_at, total_orders, total_items_sold, income_received, items_json)
      SELECT id, started_at, ended_at, total_orders, total_items_sold, income_received, items_json
      FROM admin_sales_history
    `);
  }
  await db.promise().query(
    `INSERT IGNORE INTO order_stats_state (state_id, last_reset_timestamp)
     SELECT 1, COALESCE(MAX(ended_at), 0) FROM order_stats_history`
  );
  await db.promise().query(`
    UPDATE orders o
    INNER JOIN order_payment_sessions p ON p.order_code = o.order_code
    SET o.customer_id = p.customer_id
    WHERE o.customer_id IS NULL
  `);
}

function initializeLoyaltySchemaWhenAvailable() {
  initializeLoyaltySchema()
    .then(() => {
      loyaltyStorageReady = true;
      console.log('Customer loyalty storage is ready');
    })
    .catch((error) => {
      console.error('Could not initialize customer loyalty storage:', error);
      const retryTimer = setTimeout(initializeLoyaltySchemaWhenAvailable, 30000);
      retryTimer.unref();
    });
}

db.connect((err) => {
  if (err) {
    console.error('Database connection failed:', err);
  } else {
db.query('SELECT DATABASE() AS current_db', (err, results) => {
  if (err) {
    console.error('Could not identify connected database:', err);
  } else {
    console.log('Actually connected to database:', results[0].current_db);
  }
});
    // Ensure status column supports UNCONFIRMED, READY, SERVED, and COMPLETED
    db.query(
      "ALTER TABLE orders MODIFY COLUMN status VARCHAR(32) NOT NULL DEFAULT 'UNCONFIRMED'",
      (alterErr) => {
        if (alterErr) {
          console.warn('Note checking orders.status column:', alterErr.message);
        }
      }
    );
    db.query(
      `CREATE TABLE IF NOT EXISTS order_payment_sessions (
        order_code VARCHAR(32) NOT NULL,
        order_id BIGINT NOT NULL,
        customer_id VARCHAR(64) NOT NULL,
        payment_session_id VARCHAR(128) NOT NULL UNIQUE,
        payment_status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
        payment_link_url TEXT NOT NULL,
        payment_id VARCHAR(128) NULL,
        payment_type VARCHAR(16) NOT NULL DEFAULT 'SESSION',
        amount DECIMAL(12, 2) NOT NULL,
        currency VARCHAR(8) NOT NULL DEFAULT 'PHP',
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (order_code)
      ) ENGINE=InnoDB`,
      (paymentTableErr) => {
        if (paymentTableErr) {
          console.error('Could not initialize payment session storage:', paymentTableErr);
          return;
        }
        db.query(
          "ALTER TABLE order_payment_sessions ADD COLUMN payment_type VARCHAR(16) NOT NULL DEFAULT 'SESSION'",
          (paymentTypeErr) => {
            if (paymentTypeErr && paymentTypeErr.code !== 'ER_DUP_FIELDNAME') {
              console.error('Could not initialize payment provider type:', paymentTypeErr);
              return;
            }
            orderPaymentsTableReady = true;
            initializeLoyaltySchemaWhenAvailable();
          }
        );
      }
    );
  }
});

// ------------------------------------------------------------------
// REGISTER ROUTE
// ------------------------------------------------------------------
app.post('/api/register', async (req, res) => {
  const { email, username, contact, password, role } = req.body;
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const normalizedUsername = typeof username === 'string' ? username.trim() : '';
  const fullNameValue = normalizedUsername || '';

  if (!normalizedEmail || !normalizedUsername || typeof password !== 'string' || !password) {
    return res.status(400).json({ message: 'Please fill in all required fields.' });
  }

  let connection;
  let registrationLockAcquired = false;

  try {
    const hashedPassword = await bcrypt.hash(password, 10);
    const userRole = role || 'customer';
    const userStatus = 'ACTIVE';

    connection = await loyaltyPool.promise().getConnection();
    const lockName = 'mr_hungry_user_registration';
    const [lockRows] = await connection.query('SELECT GET_LOCK(?, 10) AS acquired', [lockName]);
    registrationLockAcquired = Number(lockRows[0]?.acquired) === 1;
    if (!registrationLockAcquired) {
      return res.status(503).json({ message: 'Registration is busy. Please try again.' });
    }

    const [matchingUsers] = await connection.query(
      `SELECT
         EXISTS(SELECT 1 FROM users WHERE LOWER(email) = LOWER(?)) AS emailExists,
         EXISTS(SELECT 1 FROM users WHERE LOWER(username) = LOWER(?)) AS usernameExists`,
      [normalizedEmail, normalizedUsername]
    );
    const conflicts = [];
    if (Number(matchingUsers[0].emailExists)) conflicts.push('This email address is already registered.');
    if (Number(matchingUsers[0].usernameExists)) conflicts.push('This username is already taken.');
    if (conflicts.length > 0) {
      return res.status(409).json({ message: conflicts.join(' ') });
    }

    try {
      await connection.query(
        'INSERT INTO users (email, username, full_name, contact, password, password_hash, role, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [normalizedEmail, normalizedUsername, fullNameValue, contact || '', hashedPassword, hashedPassword, userRole, userStatus]
      );
    } catch (error) {
      if (error.code !== 'ER_BAD_FIELD_ERROR') throw error;
      await connection.query(
        'INSERT INTO users (email, username, full_name, contact, password, password_hash, role) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [normalizedEmail, normalizedUsername, fullNameValue, contact || '', hashedPassword, hashedPassword, userRole]
      );
    }

    return res.status(201).json({ message: 'User registered successfully!' });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ message: 'This email address or username is already in use.' });
    }
    console.error('Server error during registration:', error);
    return res.status(500).json({ message: 'Server error during registration.' });
  } finally {
    if (connection && registrationLockAcquired) {
      try {
        await connection.query('SELECT RELEASE_LOCK(?)', ['mr_hungry_user_registration']);
      } catch (releaseError) {
        console.error('Could not release registration lock:', releaseError.message);
      }
    }
    connection?.release();
  }
});

// ------------------------------------------------------------------
// LOGIN ROUTE (Includes INACTIVE status check)
// ------------------------------------------------------------------
app.post('/api/login', (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ message: 'Please provide email and password.' });
  }

  const sql = 'SELECT * FROM users WHERE email = ?';
  db.query(sql, [email], async (err, results) => {
    if (err) return res.status(500).json({ message: 'Database error.' });

    if (results.length === 0) {
      return res.status(400).json({ message: 'Invalid email or password.' });
    }

    const user = results[0];

    if (user.status && user.status.toUpperCase() === 'INACTIVE') {
      return res.status(403).json({ message: 'Account is deactivated. Contact an admin.' });
    }

    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
      return res.status(400).json({ message: 'Invalid email or password.' });
    }

    res.json({
      message: 'Login successful!',
      sessionToken: createSessionToken(user.user_id || user.id),
      user: {
        id: user.user_id || user.id,
        username: user.username,
        email: user.email,
        contact: user.contact,
        role: user.role,
        status: user.status || 'ACTIVE'
      }
    });
  });
});

// ------------------------------------------------------------------
// GET ALL USERS (SYSTEM AUDIT & ACCOUNT INFORMATION)
// ------------------------------------------------------------------
app.get('/api/users', (req, res) => {
  const sql = 'SELECT * FROM users';
  
  db.query(sql, (err, results) => {
    if (err) {
      console.error('Database Error fetching users:', err);
      return res.status(500).json({ message: 'Database error.' });
    }
    
    const users = results.map(user => ({
      id: user.user_id || user.id, 
      email: user.email,
      username: user.username,
      status: user.status ? user.status.toUpperCase() : 'ACTIVE', 
      role: user.role ? user.role.toUpperCase() : 'CUSTOMER'
    }));
    
    res.json(users);
  });
});

// ------------------------------------------------------------------
// CUSTOMER PROFILE UPDATE (PASSWORD VERIFIED; PROFILE FIELDS ONLY)
// ------------------------------------------------------------------
app.put('/api/users/:id/profile', (req, res) => {
  const userId = String(req.params.id || '').trim();
  const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
  const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const contact = typeof req.body.contact === 'string' ? req.body.contact.trim() : '';
  const newPassword = typeof req.body.newPassword === 'string' ? req.body.newPassword : '';
  const authenticatedUserId = getSessionUserId(req);

  if (!/^\d+$/.test(userId) || !username || username.length > 100 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
      contact.length > 50 ||
      (newPassword && (newPassword.length < 6 || Buffer.byteLength(newPassword, 'utf8') > 72))) {
    return res.status(400).json({ message: 'Enter valid profile information and a password of 6 to 72 bytes if changing it.' });
  }
  if (!authenticatedUserId) {
    return res.status(401).json({ message: 'Your session has expired. Please sign in again.' });
  }
  if (authenticatedUserId !== userId) {
    return res.status(403).json({ message: 'You can only update your own customer profile.' });
  }

  const loadUser = (idColumn) => {
    db.query(`SELECT * FROM users WHERE ${idColumn} = ?`, [userId], async (err, results) => {
      if (err && idColumn === 'user_id' && err.code === 'ER_BAD_FIELD_ERROR') {
        return loadUser('id');
      }
      if (err) {
        console.error('Database Error loading customer profile:', err);
        return res.status(500).json({ message: 'Could not load your profile.' });
      }
      if (!results.length) return res.status(404).json({ message: 'Customer account not found.' });

      const user = results[0];
      if (String(user.role || '').toUpperCase() !== 'CUSTOMER') {
        return res.status(403).json({ message: 'This profile update is only available to customer accounts.' });
      }
      if (user.status && String(user.status).toUpperCase() === 'INACTIVE') {
        return res.status(403).json({ message: 'This customer account is deactivated.' });
      }

      try {
        const passwordHash = newPassword ? await bcrypt.hash(newPassword, 10) : null;
        const sql = passwordHash
          ? `UPDATE users SET username = ?, email = ?, contact = ?, password = ? WHERE ${idColumn} = ?`
          : `UPDATE users SET username = ?, email = ?, contact = ? WHERE ${idColumn} = ?`;
        const params = passwordHash
          ? [username, email, contact, passwordHash, userId]
          : [username, email, contact, userId];

        db.query(sql, params, (updateErr) => {
            if (updateErr) {
              if (updateErr.code === 'ER_DUP_ENTRY') {
                return res.status(409).json({ message: 'That email address is already in use.' });
              }
              console.error('Database Error updating customer profile:', updateErr);
              return res.status(500).json({ message: 'Could not update your profile.' });
            }

            return res.json({
              message: 'Profile updated successfully.',
              passwordChanged: Boolean(passwordHash),
              user: {
                id: user.user_id || user.id || Number(userId),
                username,
                email,
                contact,
                role: user.role,
                status: user.status || 'ACTIVE'
              }
            });
          });
      } catch (error) {
        console.error('Could not update customer profile:', error);
        return res.status(500).json({ message: 'Could not update your profile.' });
      }
    });
  };

  loadUser('user_id');
});

// ------------------------------------------------------------------
// UPDATE USER (ACCOUNT INFORMATION MODAL)
// ------------------------------------------------------------------
app.put('/api/users/:id', async (req, res) => {
  const userId = String(req.params.id || '').trim();
  const { username, email, password, role, status } = req.body;
  const userRole = typeof role === 'string' ? role.trim().toLowerCase() : '';
  const userStatus = typeof status === 'string' ? status.trim().toUpperCase() : '';

  if (!/^[1-9]\d*$/.test(userId)) {
    return res.status(400).json({ message: 'A valid user ID is required.' });
  }
  if (!['admin', 'cashier', 'customer'].includes(userRole)) {
    return res.status(400).json({ message: 'Choose a valid account role.' });
  }
  if (!['ACTIVE', 'INACTIVE'].includes(userStatus)) {
    return res.status(400).json({ message: 'Choose a valid account status.' });
  }

  try {
    let sql;
    let params;

    if (password && password.trim() !== '') {
      const hashedPassword = await bcrypt.hash(password, 10);
      sql = 'UPDATE users SET username = ?, email = ?, password = ?, role = ?, status = ? WHERE user_id = ?';
      params = [username, email, hashedPassword, userRole, userStatus, userId];
    } else {
      sql = 'UPDATE users SET username = ?, email = ?, role = ?, status = ? WHERE user_id = ?';
      params = [username, email, userRole, userStatus, userId];
    }

    db.query(sql, params, (err, result) => {
      if (err) {
        console.error('Database Error updating user:', err);
        if (err.code === 'ER_BAD_FIELD_ERROR') {
           const fallbackSql = sql.replace('user_id = ?', 'id = ?');
           db.query(fallbackSql, params, (err2, result2) => {
              if (err2) return res.status(500).json({ message: 'Database error.' });
              return res.json({ message: 'User updated successfully!' });
           });
           return;
        }
        return res.status(500).json({ message: 'Database error.' });
      }
      res.json({ message: 'User updated successfully!' });
    });
  } catch (error) {
    console.error('Server error during update:', error);
    res.status(500).json({ message: 'Server error.' });
  }
});

// ------------------------------------------------------------------
// DELETE USER (SYSTEM AUDIT & ACCOUNT INFORMATION)
// ------------------------------------------------------------------
app.delete('/api/users/:id', (req, res) => {
  const userId = req.params.id;
  const sql = 'DELETE FROM users WHERE user_id = ?';
  
  db.query(sql, [userId], (err, result) => {
    if (err) {
      console.error('Database Error deleting user:', err);
      if (err.code === 'ER_BAD_FIELD_ERROR') {
        const fallbackSql = 'DELETE FROM users WHERE id = ?';
        db.query(fallbackSql, [userId], (err2, result2) => {
          if (err2) return res.status(500).json({ message: 'Database error.' });
          return res.json({ message: 'User deleted successfully!' });
        });
        return;
      }
      return res.status(500).json({ message: 'Database error.' });
    }
    res.json({ message: 'User deleted successfully!' });
  });
});

// ==================================================================
// MENU MANAGEMENT ROUTES (PRODUCTS, CATEGORIES, DEALS, TOP PICKS)
// ==================================================================

function parseLoyaltyPoints(value) {
  const points = Number(value ?? 0);
  if (!Number.isFinite(points) || points < 0 || points > 100000 ||
      Math.abs(points * 100 - Math.round(points * 100)) > 1e-8) {
    return null;
  }
  return Math.round(points * 100) / 100;
}

function parseMilestoneGoals(value) {
  let goals;
  try {
    goals = Array.isArray(value) ? value : JSON.parse(value || '[5,10]');
  } catch (error) {
    return null;
  }
  if (!Array.isArray(goals) || goals.length < 1 || goals.length > 10) return null;
  const parsedGoals = goals.map(parseLoyaltyPoints);
  if (parsedGoals.some(goal => goal === null || goal <= 0)) return null;
  if (new Set(parsedGoals.map(goal => Math.round(goal * 100))).size !== parsedGoals.length) return null;
  return parsedGoals.sort((first, second) => first - second);
}

function requireLoyaltyStorage(res) {
  if (loyaltyStorageReady) return true;
  res.status(503).json({ message: 'Customer rewards are still initializing. Please try again shortly.' });
  return false;
}

async function getActiveCustomer(userId) {
  const [users] = await db.promise().query(
    'SELECT user_id, role, status FROM users WHERE user_id = ?',
    [userId]
  );
  const user = users[0];
  if (!user || String(user.role || '').toUpperCase() !== 'CUSTOMER' ||
      String(user.status || 'ACTIVE').toUpperCase() === 'INACTIVE') {
    throw createRouteError(403, 'An active customer account is required for rewards.');
  }
  return user;
}

async function getActiveAdmin(userId) {
  const [users] = await db.promise().query(
    'SELECT user_id, role, status FROM users WHERE user_id = ?',
    [userId]
  );
  const user = users[0];
  if (!user || String(user.role || '').toUpperCase() !== 'ADMIN' ||
      String(user.status || 'ACTIVE').toUpperCase() === 'INACTIVE') {
    throw createRouteError(403, 'An active admin account is required to change loyalty settings.');
  }
  return user;
}

function requireSalesHistoryStorage(res) {
  if (loyaltyStorageReady) return true;
  res.status(503).json({ message: 'Sales history storage is still initializing. Please try again shortly.' });
  return false;
}

function parseArchivedSalesPeriod(value) {
  const id = typeof value?.id === 'string' ? value.id.trim() : '';
  const startedAt = value?.startedAt === null ? null : Number(value?.startedAt);
  const endedAt = Number(value?.endedAt);
  const totalOrders = Number(value?.totalOrders);
  const totalItemsSold = Number(value?.totalItemsSold);
  const incomeReceived = Number(value?.incomeReceived);
  const rawItems = value?.items;

  if (!/^[a-zA-Z0-9_-]{1,96}$/.test(id) ||
      (startedAt !== null && (!Number.isSafeInteger(startedAt) || startedAt < 0)) ||
      !Number.isSafeInteger(endedAt) || endedAt <= 0 ||
      !Number.isSafeInteger(totalOrders) || totalOrders < 0 ||
      !Number.isSafeInteger(totalItemsSold) || totalItemsSold < 0 ||
      !Number.isFinite(incomeReceived) || incomeReceived < 0 || incomeReceived >= 1000000000000 ||
      !Array.isArray(rawItems) || rawItems.length > 1000) {
    return null;
  }

  const items = rawItems.map(item => {
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
    const quantity = Number(item?.quantity);
    const income = Number(item?.income);
    if (!name || name.length > 255 || !Number.isSafeInteger(quantity) || quantity < 0 ||
        !Number.isFinite(income) || income < 0 || income >= 1000000000000) {
      return null;
    }
    return { name, quantity, income: Math.round(income * 100) / 100 };
  });
  if (items.some(item => item === null)) return null;

  return {
    id,
    startedAt,
    endedAt,
    totalOrders,
    totalItemsSold,
    incomeReceived: Math.round(incomeReceived * 100) / 100,
    items
  };
}

function mapArchivedSalesPeriod(row) {
  let items;
  try {
    items = JSON.parse(row.items_json);
  } catch (error) {
    throw new Error(`Archived sales period ${row.id} contains invalid item data.`);
  }
  if (!Array.isArray(items)) {
    throw new Error(`Archived sales period ${row.id} contains invalid item data.`);
  }
  return {
    id: String(row.id),
    startedAt: row.started_at === null ? null : Number(row.started_at),
    endedAt: Number(row.ended_at),
    totalOrders: Number(row.total_orders),
    totalItemsSold: Number(row.total_items_sold),
    incomeReceived: Number(row.income_received),
    items
  };
}

app.get('/api/admin/sales-history', async (req, res) => {
  if (!requireSalesHistoryStorage(res)) return;
  const userId = getSessionUserId(req);
  if (!userId) return res.status(401).json({ message: 'Please sign in again to view sales history.' });

  try {
    await getActiveAdmin(userId);
    const [rows] = await db.promise().query(
      'SELECT id, started_at, ended_at, total_orders, total_items_sold, income_received, items_json FROM order_stats_history ORDER BY ended_at DESC'
    );
    return res.json({ history: rows.map(mapArchivedSalesPeriod) });
  } catch (error) {
    console.error('Could not load sales history:', error);
    return res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : 'Could not load sales history.'
    });
  }
});

app.post('/api/admin/sales-history', async (req, res) => {
  if (!requireSalesHistoryStorage(res)) return;
  const userId = getSessionUserId(req);
  if (!userId) return res.status(401).json({ message: 'Please sign in again to save sales history.' });

  const requestedPeriods = req.body?.periods;
  const periods = Array.isArray(requestedPeriods)
    ? requestedPeriods.map(parseArchivedSalesPeriod)
    : null;
  const resetTimestamp = req.body?.resetTimestamp === undefined
    ? null
    : Number(req.body.resetTimestamp);
  if (!periods || periods.length > 500 || periods.some(period => period === null) ||
      new Set(periods.map(period => period.id)).size !== periods.length ||
      (resetTimestamp !== null && (!Number.isSafeInteger(resetTimestamp) || resetTimestamp <= 0))) {
    return res.status(400).json({ message: 'Sales history contains invalid or duplicate periods.' });
  }

  let connection;
  try {
    await getActiveAdmin(userId);
    connection = await loyaltyPool.promise().getConnection();
    await connection.beginTransaction();
    for (const period of periods) {
      await connection.query(
        `INSERT INTO order_stats_history
          (id, started_at, ended_at, total_orders, total_items_sold, income_received, items_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE id = VALUES(id)`,
        [
          period.id,
          period.startedAt,
          period.endedAt,
          period.totalOrders,
          period.totalItemsSold,
          period.incomeReceived,
          JSON.stringify(period.items)
        ]
      );
    }
    if (resetTimestamp !== null) {
      await connection.query(
        `INSERT INTO order_stats_state (state_id, last_reset_timestamp)
         VALUES (1, ?)
         ON DUPLICATE KEY UPDATE last_reset_timestamp = GREATEST(last_reset_timestamp, VALUES(last_reset_timestamp))`,
        [resetTimestamp]
      );
    }
    await connection.commit();
    return res.status(201).json({ message: 'Sales history saved.', savedCount: periods.length });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Could not roll back sales history save:', rollbackError.message);
      }
    }
    console.error('Could not save sales history:', error);
    return res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : 'Could not save sales history.'
    });
  } finally {
    if (connection) connection.release();
  }
});

app.delete('/api/admin/sales-history/:id', async (req, res) => {
  if (!requireSalesHistoryStorage(res)) return;
  const userId = getSessionUserId(req);
  if (!userId) return res.status(401).json({ message: 'Please sign in again to delete sales history.' });
  const id = String(req.params.id || '');
  if (!/^[a-zA-Z0-9_-]{1,96}$/.test(id)) {
    return res.status(400).json({ message: 'A valid sales history period ID is required.' });
  }

  try {
    await getActiveAdmin(userId);
    const [result] = await db.promise().query(
      'DELETE FROM order_stats_history WHERE id = ?',
      [id]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ message: 'Sales history period was not found.' });
    }
    return res.json({ message: 'Sales history period deleted.' });
  } catch (error) {
    console.error('Could not delete sales history:', error);
    return res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : 'Could not delete sales history.'
    });
  }
});

async function getLoyaltySettings(executor = db.promise()) {
  const [rows] = await executor.query(
    'SELECT earn_percentage, apply_to_all_items, milestone_goals FROM loyalty_settings WHERE settings_id = 1'
  );
  const settings = rows[0] || {};
  const milestoneGoals = parseMilestoneGoals(settings.milestone_goals);
  if (!milestoneGoals) throw new Error('Stored loyalty milestone goals are invalid.');
  return {
    earnPercentage: Number(settings.earn_percentage ?? 10),
    applyToAllItems: Number(settings.apply_to_all_items ?? 1) === 1,
    milestoneGoals
  };
}

function parseEarnPercentage(value) {
  const percentage = Number(value);
  if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100 ||
      Math.round(percentage * 100) !== percentage * 100) {
    return null;
  }
  return percentage;
}

// GET FULL MENU DATA FOR ADMIN & CUSTOMER SYNC
app.get('/api/menu-data', async (req, res) => {
  if (!requireLoyaltyStorage(res)) return;
  try {
    const [[products], [categories], [deals], [settingsRows]] = await Promise.all([
      db.promise().query('SELECT * FROM products ORDER BY product_id ASC'),
      db.promise().query('SELECT * FROM categories ORDER BY category_id ASC'),
      db.promise().query('SELECT * FROM deals ORDER BY created_at DESC'),
      db.promise().query(
        'SELECT earn_percentage, apply_to_all_items, milestone_goals FROM loyalty_settings WHERE settings_id = 1'
      )
    ]);
    const settings = settingsRows[0] || {};
    const milestoneGoals = parseMilestoneGoals(settings.milestone_goals);
    if (!milestoneGoals) throw new Error('Stored loyalty milestone goals are invalid.');
    return res.json({
      items: products.map(p => ({
        id: p.product_id.toString(),
        name: p.product_name,
        category: p.category,
        status: p.is_available ? 'AVAILABLE' : 'UNAVAILABLE',
        price: parseFloat(p.price),
        image: p.image && p.image !== 'wings.jpg' ? p.image : null,
        isTopPick: Boolean(p.is_top_pick),
        isPointsEligible: Boolean(p.is_points_eligible),
        pointsEarned: Number(p.points_earned || 0),
        pointsCost: Number(p.points_cost || 0)
      })),
      loyaltySettings: {
        earnPercentage: Number(settings.earn_percentage ?? 10),
        applyToAllItems: Number(settings.apply_to_all_items ?? 1) === 1,
        milestoneGoals
      },
      categories: categories.map(c => c.category_name),
      deals: deals.map(d => ({
        id: d.deal_id.toString(),
        image: d.image
      }))
    });
  } catch (error) {
    console.error('Error fetching menu data:', error.message);
    return res.status(500).json({ message: 'Could not load menu and loyalty settings.' });
  }
});

app.get('/api/loyalty/settings', async (req, res) => {
  if (!requireLoyaltyStorage(res)) return;
  const userId = getSessionUserId(req);
  if (!userId) return res.status(401).json({ message: 'Please sign in again to view loyalty settings.' });

  try {
    await getActiveAdmin(userId);
    res.json(await getLoyaltySettings());
  } catch (error) {
    console.error('Could not load loyalty settings:', error.message);
    res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : 'Could not load loyalty settings.'
    });
  }
});

app.put('/api/loyalty/settings', async (req, res) => {
  if (!requireLoyaltyStorage(res)) return;
  const userId = getSessionUserId(req);
  if (!userId) return res.status(401).json({ message: 'Please sign in again to save loyalty settings.' });

  const earnPercentage = parseEarnPercentage(req.body?.earnPercentage);
  const applyToAllItems = req.body?.applyToAllItems;
  const milestoneGoals = Array.isArray(req.body?.milestoneGoals)
    ? parseMilestoneGoals(req.body.milestoneGoals)
    : null;
  const requestedItems = req.body?.items;
  if (earnPercentage === null || typeof applyToAllItems !== 'boolean' || !milestoneGoals ||
      !Array.isArray(requestedItems) || requestedItems.length > 500) {
    return res.status(400).json({ message: 'Enter a valid earning percentage, one to ten unique milestone goals, and valid item settings.' });
  }

  const items = requestedItems.map(item => ({
    id: Number(item?.id),
    isPointsEligible: item?.isPointsEligible,
    pointsCost: parseLoyaltyPoints(item?.pointsCost)
  }));
  if (items.some(item =>
    !Number.isSafeInteger(item.id) || item.id <= 0 ||
    typeof item.isPointsEligible !== 'boolean' || item.pointsCost === null
  ) || new Set(items.map(item => item.id)).size !== items.length) {
    return res.status(400).json({ message: 'Each item must have a valid ID, eligibility flag, and reward point cost.' });
  }

  let connection;
  try {
    await getActiveAdmin(userId);
    connection = await loyaltyPool.promise().getConnection();
    await connection.beginTransaction();
    await connection.query(
      'UPDATE loyalty_settings SET earn_percentage = ?, apply_to_all_items = ?, milestone_goals = ? WHERE settings_id = 1',
      [earnPercentage, applyToAllItems ? 1 : 0, JSON.stringify(milestoneGoals)]
    );

    if (items.length > 0) {
      const [existingItems] = await connection.query(
        'SELECT product_id FROM products WHERE product_id IN (?)',
        [items.map(item => item.id)]
      );
      if (existingItems.length !== items.length) {
        throw createRouteError(409, 'One or more menu items changed. Reload the menu and try again.');
      }
      for (const item of items) {
        await connection.query(
          'UPDATE products SET is_points_eligible = ?, points_cost = ? WHERE product_id = ?',
          [item.isPointsEligible ? 1 : 0, item.pointsCost, item.id]
        );
      }
    }

    await connection.commit();
    res.json({
      message: 'Loyalty settings saved.',
      earnPercentage,
      applyToAllItems,
      milestoneGoals
    });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Could not roll back loyalty settings:', rollbackError.message);
      }
    }
    console.error('Could not save loyalty settings:', error);
    res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : 'Could not save loyalty settings.'
    });
  } finally {
    connection?.release();
  }
});

app.get('/api/loyalty/balance', async (req, res) => {
  if (!requireLoyaltyStorage(res)) return;
  const userId = getSessionUserId(req);
  if (!userId) return res.status(401).json({ message: 'Please sign in again to view your rewards.' });

  try {
    await getActiveCustomer(userId);
    const [rows] = await db.promise().query(
      'SELECT points_balance FROM customer_loyalty_balances WHERE user_id = ?',
      [userId]
    );
    res.json({ pointsBalance: Number(rows[0]?.points_balance || 0) });
  } catch (error) {
    console.error('Could not load customer rewards:', error.message);
    res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : 'Could not load rewards.' });
  }
});

app.post('/api/loyalty/redeem', async (req, res) => {
  if (!requireLoyaltyStorage(res)) return;
  const userId = getSessionUserId(req);
  if (!userId) return res.status(401).json({ message: 'Please sign in again to redeem a reward.' });
  const productId = Number(req.body?.productId);
  if (!Number.isSafeInteger(productId) || productId <= 0) {
    return res.status(400).json({ message: 'Choose a valid reward item.' });
  }

  try {
    await getActiveCustomer(userId);
    const [[product]] = await db.promise().query(
      'SELECT product_id, product_name, category, image, is_available, points_earned, points_cost FROM products WHERE product_id = ?',
      [productId]
    );
    if (!product || Number(product.is_available) !== 1 || Number(product.points_cost) <= 0) {
      return res.status(404).json({ message: 'This reward is not currently available.' });
    }

    const [[balanceRow]] = await db.promise().query(
      'SELECT points_balance FROM customer_loyalty_balances WHERE user_id = ?',
      [userId]
    );
    const pointsBalance = Number(balanceRow?.points_balance || 0);
    const pointsCost = Number(product.points_cost);
    if (Math.round(pointsBalance * 100) < Math.round(pointsCost * 100)) {
      return res.status(409).json({ message: 'You do not have enough points for this reward.' });
    }

    res.json({
      pointsBalance,
      item: {
        id: String(product.product_id),
        name: product.product_name,
        category: product.category,
        image: product.image && product.image !== 'wings.jpg' ? product.image : null,
        status: 'AVAILABLE',
        price: 0,
        pointsEarned: 0,
        pointsCost,
        isReward: true,
        rewardLabel: 'FREE REWARD'
      }
    });
  } catch (error) {
    console.error('Could not redeem customer reward:', error.message);
    res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : 'Could not redeem this reward.' });
  }
});

// ADD NEW PRODUCT (Quantity removed; controlled via AVAILABLE / UNAVAILABLE status)
app.post('/api/products', (req, res) => {
  if (!requireLoyaltyStorage(res)) return;
  const { name, category, price, image } = req.body;
  const isPointsEligible = req.body.isPointsEligible === true;
  const pointsCost = parseLoyaltyPoints(req.body.pointsCost);
  if (typeof req.body.isPointsEligible !== 'boolean' || pointsCost === null) {
    return res.status(400).json({ message: 'Set item eligibility and a reward cost from 0 to 100,000 points.' });
  }
  const sql = `
    INSERT INTO products (product_name, category, price, image, is_available, is_top_pick,
                          is_points_eligible, points_cost)
    VALUES (?, ?, ?, ?, 1, 0, ?, ?)
  `;
  db.query(sql, [name, category, price, image || null, isPointsEligible ? 1 : 0, pointsCost], (err, result) => {
    if (err) {
      console.error('Error adding product:', err);
      return res.status(500).json({ message: 'Error adding product', error: err });
    }
    res.status(201).json({ id: result.insertId.toString(), message: 'Product added!' });
  });
});

// BULK UPDATE PRODUCTS (Saves edited names, prices, status, picks, and reward tags)
app.put('/api/products/bulk', async (req, res) => {
  if (!requireLoyaltyStorage(res)) return;
  const { items } = req.body;
  if (!Array.isArray(items) || items.length === 0) {
    return res.json({ message: 'No items to update.' });
  }

  if (items.some(item =>
    typeof item?.isPointsEligible !== 'boolean' ||
    parseLoyaltyPoints(item?.pointsCost) === null
  )) {
    return res.status(400).json({ message: 'Set item eligibility and a reward cost from 0 to 100,000 points.' });
  }

  const updates = items.map(item => {
    const isPointsEligible = item.isPointsEligible ? 1 : 0;
    const pointsCost = parseLoyaltyPoints(item.pointsCost);
    const isAvailable = item.status === 'AVAILABLE' ? 1 : 0;
    const isTopPick = item.isTopPick ? 1 : 0;
    const sql = 'UPDATE products SET product_name = ?, price = ?, is_available = ?, is_top_pick = ?, is_points_eligible = ?, points_cost = ? WHERE product_id = ?';
    return [sql, [item.name, item.price, isAvailable, isTopPick, isPointsEligible, pointsCost, item.id]];
  });

  try {
    await Promise.all(updates.map(([sql, params]) => db.promise().query(sql, params)));
    res.json({ message: 'All menu changes saved to database!' });
  } catch (error) {
    console.error('Error bulk updating products:', error);
    res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : 'Failed to save menu changes.' });
  }
});

// TOGGLE INDIVIDUAL ITEM AVAILABILITY STATUS
app.patch('/api/products/:id/status', (req, res) => {
  const isAvailable = req.body.status === 'AVAILABLE' ? 1 : 0;
  db.query('UPDATE products SET is_available = ? WHERE product_id = ?', [isAvailable, req.params.id], (err) => {
    if (err) return res.status(500).json({ message: 'Error updating status', error: err });
    res.json({ message: 'Item status updated!' });
  });
});

// DELETE PRODUCT
app.delete('/api/products/:id', (req, res) => {
  db.query('DELETE FROM products WHERE product_id = ?', [req.params.id], (err) => {
    if (err) return res.status(500).json({ message: 'Error deleting product', error: err });
    res.json({ message: 'Product deleted!' });
  });
});

// TOGGLE TOP PICK STAR
app.patch('/api/products/:id/top-pick', (req, res) => {
  const isTopPick = req.body.isTopPick ? 1 : 0;
  db.query('UPDATE products SET is_top_pick = ? WHERE product_id = ?', [isTopPick, req.params.id], (err) => {
    if (err) return res.status(500).json({ message: 'Error updating top pick', error: err });
    res.json({ message: 'Top pick updated!' });
  });
});

// ADD CATEGORY
app.post('/api/categories', (req, res) => {
  const { name } = req.body;
  db.query('INSERT INTO categories (category_name) VALUES (?)', [name], (err, result) => {
    if (err) return res.status(500).json({ message: 'Category already exists or DB error', error: err });
    res.status(201).json({ id: result.insertId, name });
  });
});

// UPDATE CATEGORY NAME AND ITS PRODUCTS
app.put('/api/categories/:name', async (req, res) => {
  const oldName = req.params.name.trim();
  const newName = typeof req.body.name === 'string' ? req.body.name.trim().toUpperCase() : '';

  if (!oldName || !newName || newName === 'ALL' || newName.length > 255) {
    return res.status(400).json({ message: 'Enter a valid category name.' });
  }

  let connection;
  try {
    connection = await loyaltyPool.promise().getConnection();
    await connection.beginTransaction();

    const [existingCategories] = await connection.query(
      'SELECT category_name FROM categories WHERE category_name = ?',
      [oldName]
    );
    if (existingCategories.length === 0) {
      throw createRouteError(404, 'Category not found.');
    }

    if (newName !== oldName) {
      const [conflictingCategories] = await connection.query(
        'SELECT category_name FROM categories WHERE category_name = ?',
        [newName]
      );
      if (conflictingCategories.length > 0) {
        throw createRouteError(409, 'This category already exists.');
      }

      await connection.query(
        'UPDATE products SET category = ? WHERE category = ?',
        [newName, oldName]
      );
      await connection.query(
        'UPDATE categories SET category_name = ? WHERE category_name = ?',
        [newName, oldName]
      );
    }

    await connection.commit();
    res.json({ message: 'Category updated.', oldName, name: newName });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Could not roll back category update:', rollbackError.message);
      }
    }
    console.error('Could not update category:', error);
    res.status(error.statusCode || (error.code === 'ER_DUP_ENTRY' ? 409 : 500)).json({
      message: error.statusCode ? error.message :
        error.code === 'ER_DUP_ENTRY' ? 'This category already exists.' : 'Could not update category.'
    });
  } finally {
    connection?.release();
  }
});

// DELETE CATEGORY & ITS ITEMS
app.delete('/api/categories/:name', (req, res) => {
  const catName = decodeURIComponent(req.params.name);
  db.query('DELETE FROM products WHERE category = ?', [catName], (err) => {
    if (err) return res.status(500).json({ message: 'Error deleting category items', error: err });
    db.query('DELETE FROM categories WHERE category_name = ?', [catName], (err) => {
      if (err) return res.status(500).json({ message: 'Error deleting category', error: err });
      res.json({ message: 'Category deleted!' });
    });
  });
});

// ADD NEW DEAL BANNER
app.post('/api/deals', (req, res) => {
  const { image } = req.body;
  db.query('INSERT INTO deals (image) VALUES (?)', [image], (err, result) => {
    if (err) return res.status(500).json({ message: 'Error adding deal', error: err });
    res.status(201).json({ id: result.insertId.toString(), image });
  });
});

// DELETE DEAL BANNER
app.delete('/api/deals/:id', (req, res) => {
  db.query('DELETE FROM deals WHERE deal_id = ?', [req.params.id], (err) => {
    if (err) return res.status(500).json({ message: 'Error deleting deal', error: err });
    res.json({ message: 'Deal deleted!' });
  });
});

function parseItemsJson(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    if (!value.trim()) return [];
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      console.error('Failed to parse items_json:', err.message);
      return [];
    }
  }
  if (value && typeof value === 'object') return [];
  return [];
}

async function prepareOrderItems(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
    throw createRouteError(400, 'Order must include between 1 and 50 items.');
  }

  const requestedItems = items.map((item) => ({
    id: Number(item?.id),
    quantity: Number(item?.quantity),
    isReward: item?.isReward === true
  }));
  if (requestedItems.some(item =>
    !Number.isSafeInteger(item.id) || item.id <= 0 ||
    !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 99
  )) {
    throw createRouteError(400, 'Order items must have valid product IDs and quantities.');
  }

  const productIds = [...new Set(requestedItems.map(item => item.id))];
  const [products] = await db.promise().query(
    `SELECT product_id, product_name, category, price, image, is_available,
            is_points_eligible, points_cost
     FROM products WHERE product_id IN (?)`,
    [productIds]
  );
  const loyaltySettings = await getLoyaltySettings();
  const productsById = new Map(products.map(product => [Number(product.product_id), product]));

  return requestedItems.map(requested => {
    const product = productsById.get(requested.id);
    if (!product || Number(product.is_available) !== 1) {
      throw createRouteError(409, 'An item in this order is unavailable. Please update your cart.');
    }

    const price = Number(product.price);
    const pointsCost = parseLoyaltyPoints(product.points_cost);
    if (!Number.isFinite(price) || price < 0 || pointsCost === null) {
      throw createRouteError(500, 'A menu item has invalid price or reward settings.');
    }
    if (requested.isReward && pointsCost <= 0) {
      throw createRouteError(400, `${product.product_name} is not configured as a reward.`);
    }

    return {
      id: requested.id,
      name: product.product_name,
      category: product.category,
      price: requested.isReward ? 0 : price,
      image: typeof product.image === 'string' && !product.image.startsWith('data:')
        ? product.image
        : '',
      quantity: requested.quantity,
      earnPercentage: loyaltySettings.earnPercentage,
      isPointsEligible: Boolean(product.is_points_eligible),
      qualifiesForPoints: !requested.isReward && (
        loyaltySettings.applyToAllItems || Number(product.is_points_eligible) === 1
      ),
      pointsCost: requested.isReward ? pointsCost : 0,
      isReward: requested.isReward,
      rewardLabel: requested.isReward ? 'FREE REWARD' : ''
    };
  });
}

function getOrderLoyaltyTotals(items) {
  const totals = items.reduce((result, item) => {
    const quantity = Number(item.quantity) || 0;
    if (item.isReward === true) {
      result.pointsCost += (Number(item.pointsCost) || 0) * quantity;
    } else if (item.qualifiesForPoints === true) {
      result.qualifyingSubtotalCents += Math.round((Number(item.price) || 0) * 100) * quantity;
      result.earnPercentage = parseEarnPercentage(item.earnPercentage) ?? result.earnPercentage;
    }
    return result;
  }, { pointsCost: 0, qualifyingSubtotalCents: 0, earnPercentage: 0 });
  totals.pointsCost = Math.round(totals.pointsCost * 100) / 100;
  const percentageBasisPoints = Math.round(totals.earnPercentage * 100);
  totals.pointsEarned = Math.round(
    (totals.qualifyingSubtotalCents * percentageBasisPoints) / 10000
  ) / 100;
  totals.qualifyingSubtotal = totals.qualifyingSubtotalCents / 100;
  return totals;
}

async function applyOrderLoyaltyInTransaction(connection, order) {
  const customerId = Number(order.customer_id) || null;
  const totals = getOrderLoyaltyTotals(parseItemsJson(order.items_json));
  if (totals.pointsCost > 0 && !customerId) {
    throw createRouteError(409, 'This reward order is not linked to a customer account.');
  }
  if (!customerId) {
    return { pointsAwarded: 0, pointsRedeemed: 0, pointsBalance: null };
  }

  const [users] = await connection.query(
    'SELECT role FROM users WHERE user_id = ? FOR UPDATE',
    [customerId]
  );
  if (!users.length || String(users[0].role || '').toUpperCase() !== 'CUSTOMER') {
    if (totals.pointsCost > 0) {
      throw createRouteError(403, 'A customer account is required to redeem this reward.');
    }
    return { pointsAwarded: 0, pointsRedeemed: 0, pointsBalance: null };
  }

  const [transactions] = await connection.query(
    'SELECT transaction_type, points FROM customer_loyalty_transactions WHERE order_id = ?',
    [order.order_id]
  );
  if (transactions.length > 0) {
    const [existingBalances] = await connection.query(
      'SELECT points_balance FROM customer_loyalty_balances WHERE user_id = ?',
      [customerId]
    );
    return {
      pointsAwarded: Number(transactions.find(row => row.transaction_type === 'EARN')?.points || 0),
      pointsRedeemed: Number(transactions.find(row => row.transaction_type === 'REDEEM')?.points || 0),
      pointsBalance: Number(existingBalances[0]?.points_balance || 0),
      alreadyApplied: true
    };
  }

  await connection.query(
    'INSERT IGNORE INTO customer_loyalty_balances (user_id, points_balance) VALUES (?, 0)',
    [customerId]
  );
  const [balances] = await connection.query(
    'SELECT points_balance FROM customer_loyalty_balances WHERE user_id = ? FOR UPDATE',
    [customerId]
  );
  let pointsBalance = Number(balances[0]?.points_balance || 0);
  if (Math.round(pointsBalance * 100) < Math.round(totals.pointsCost * 100)) {
    throw createRouteError(409, 'The customer no longer has enough points for this reward.');
  }
  pointsBalance = Math.round((pointsBalance - totals.pointsCost + totals.pointsEarned) * 100) / 100;
  if (!Number.isFinite(pointsBalance) || pointsBalance < 0 || pointsBalance > 9999999999.99) {
    throw createRouteError(409, 'The customer points balance has reached its limit.');
  }
  await connection.query(
    'UPDATE customer_loyalty_balances SET points_balance = ? WHERE user_id = ?',
    [pointsBalance, customerId]
  );
  if (totals.pointsEarned > 0) {
    await connection.query(
      `INSERT INTO customer_loyalty_transactions (user_id, order_id, transaction_type, points)
       VALUES (?, ?, 'EARN', ?)`,
      [customerId, order.order_id, totals.pointsEarned]
    );
  }
  if (totals.pointsCost > 0) {
    await connection.query(
      `INSERT INTO customer_loyalty_transactions (user_id, order_id, transaction_type, points)
       VALUES (?, ?, 'REDEEM', ?)`,
      [customerId, order.order_id, totals.pointsCost]
    );
  }
  return {
    pointsAwarded: totals.pointsEarned,
    pointsRedeemed: totals.pointsCost,
    pointsBalance
  };
}

async function ensureCustomerCanRedeem(userId, pointsCost) {
  if (pointsCost <= 0) return;
  const [rows] = await db.promise().query(
    'SELECT points_balance FROM customer_loyalty_balances WHERE user_id = ?',
    [userId]
  );
  if (Math.round(Number(rows[0]?.points_balance || 0) * 100) < Math.round(pointsCost * 100)) {
    throw createRouteError(409, 'Your points balance is no longer enough for this reward.');
  }
}

// Helper to hydrate missing item images from the products table
function attachProductImages(items, callback) {
  if (!Array.isArray(items) || items.length === 0) return callback([]);
  db.query('SELECT product_name, image FROM products', (err, products) => {
    if (err || !Array.isArray(products)) return callback(items);
    const imageMap = new Map();
    products.forEach(p => {
      if (p.product_name && p.image && p.image !== 'wings.jpg') {
        imageMap.set(p.product_name.trim().toLowerCase(), p.image);
      }
    });
    const hydrated = items.map(item => {
      const itemName = (item.name || (item.item && item.item.name) || '').trim().toLowerCase();
      const existingImg = item.image || (item.item && item.item.image) || '';
      return {
        ...item,
        image: existingImg || imageMap.get(itemName) || ''
      };
    });
    callback(hydrated);
  });
}

function attachPaymentDetails(orders, callback) {
  const cashlessOrders = orders.filter(order => String(order.paymentMethod || '').toUpperCase() === 'CASHLESS');
  if (cashlessOrders.length === 0) return callback(null, orders);
  if (!orderPaymentsTableReady) {
    return callback(new Error('Payment storage is not ready.'));
  }

  const orderCodes = cashlessOrders.map(order => order.orderCode);
  db.query(
    `SELECT order_code, payment_status, payment_link_url, payment_type
     FROM order_payment_sessions
     WHERE order_code IN (?)`,
    [orderCodes],
    (err, payments) => {
      if (err) return callback(err);

      const paymentsByCode = new Map(
        payments.map(payment => [String(payment.order_code).toUpperCase(), payment])
      );
      callback(null, orders.map(order => {
        if (String(order.paymentMethod || '').toUpperCase() !== 'CASHLESS') return order;
        const payment = paymentsByCode.get(String(order.orderCode).toUpperCase());
        return {
          ...order,
          paymentStatus: payment?.payment_status || 'PENDING',
          checkoutUrl: payment?.payment_link_url || '',
          paymentProvider: payment?.payment_type || 'SESSION'
        };
      }));
    }
  );
}

function sendFormattedOrders(results, res) {
  if (results.length === 0) return res.json([]);

  db.query('SELECT product_name, image FROM products', (prodErr, products) => {
    const imageMap = new Map();
    if (!prodErr && Array.isArray(products)) {
      products.forEach(p => {
        if (p.product_name && p.image && p.image !== 'wings.jpg') {
          imageMap.set(p.product_name.trim().toLowerCase(), p.image);
        }
      });
    }

    const formatted = results.map(order => {
      const parsedItems = parseItemsJson(order.items_json).map(item => {
        const itemName = (item.name || (item.item && item.item.name) || '').trim().toLowerCase();
        const existingImg = item.image || (item.item && item.item.image) || '';
        return {
          ...item,
          image: existingImg || imageMap.get(itemName) || ''
        };
      });

      return {
        id: order.order_id,
        orderCode: order.order_code,
        tableNumber: order.table_number,
        items: parsedItems,
        totalAmount: order.total_amount,
        paymentMethod: order.payment_method || 'CASH',
        createdAt: order.created_at,
        status: String(order.status || 'READY').trim().toUpperCase()
      };
    });

    attachPaymentDetails(formatted, (paymentErr, ordersWithPayments) => {
      if (paymentErr) {
        console.error('Could not attach payment status to orders:', paymentErr.message);
        return res.status(500).json({ message: 'Could not load order payment status.' });
      }
      res.json(ordersWithPayments);
    });
  });
}

// ------------------------------------------------------------------
// GET ORDER STATS (PREPARING = NOT YET DONE, SERVED = DONE PRESSED)
// ------------------------------------------------------------------
app.get('/api/orders/stats', (req, res) => {
  if (!loyaltyStorageReady) {
    return res.status(503).json({ message: 'Order statistics are still initializing. Please try again shortly.' });
  }
  const sql = `
    SELECT
      SUM(CASE WHEN UPPER(status) NOT IN ('UNCONFIRMED', 'COMPLETED') THEN 1 ELSE 0 END) AS preparingCount,
      SUM(CASE WHEN UPPER(status) = 'COMPLETED' THEN 1 ELSE 0 END) AS servedCount,
      (SELECT last_reset_timestamp FROM order_stats_state WHERE state_id = 1) AS lastResetTimestamp
    FROM orders
  `;
  db.query(sql, (err, results) => {
    if (err) return res.status(500).json({ message: 'Database error.' });
    const row = results[0] || {};
    res.json({
      preparingCount: Number(row.preparingCount || 0),
      servedCount: Number(row.servedCount || 0),
      lastResetTimestamp: Number(row.lastResetTimestamp || 0)
    });
  });
});

// ------------------------------------------------------------------
// CREATE A XENDIT INVOICE FOR A CUSTOMER ORDER
// ------------------------------------------------------------------
app.post('/api/payments/xendit/create-invoice', async (req, res) => {
  if (!requireLoyaltyStorage(res)) return;
  const customerId = getSessionUserId(req);
  if (!customerId) {
    return res.status(401).json({ message: 'Please sign in again before paying online.' });
  }
  if (!orderPaymentsTableReady) {
    return res.status(503).json({ message: 'Payment storage is not ready. Please try again shortly.' });
  }

  const orderCode = typeof req.body.order_code === 'string'
    ? req.body.order_code.trim().toUpperCase()
    : '';
  const parsedTableNumber = Number(req.body.table_number);
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  if (!/^ORD-[A-Z0-9]{6}$/.test(orderCode) ||
      !Number.isInteger(parsedTableNumber) ||
      !(parsedTableNumber === 0 || (parsedTableNumber >= 1 && parsedTableNumber <= 20)) ||
      items.length === 0 || items.length > 50) {
    return res.status(400).json({ message: 'The order details are invalid.' });
  }

  let insertedOrderId = null;

  try {
    let userRows;
    try {
      [userRows] = await db.promise().query('SELECT * FROM users WHERE user_id = ?', [customerId]);
    } catch (error) {
      if (error.code !== 'ER_BAD_FIELD_ERROR') throw error;
      [userRows] = await db.promise().query('SELECT * FROM users WHERE id = ?', [customerId]);
    }

    const user = userRows[0];
    if (!user || String(user.role || '').toUpperCase() !== 'CUSTOMER' ||
        String(user.status || 'ACTIVE').toUpperCase() === 'INACTIVE') {
      return res.status(403).json({ message: 'An active customer account is required for online payment.' });
    }

    const safeItems = await prepareOrderItems(items);
    const { pointsCost } = getOrderLoyaltyTotals(safeItems);
    await ensureCustomerCanRedeem(customerId, pointsCost);

    const totalAmount = Math.round(
      safeItems.reduce((total, item) => total + item.price * item.quantity, 0) * 100
    ) / 100;
    if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
      return res.status(400).json({ message: 'The order total must be greater than zero.' });
    }

    const invoice = await createXenditInvoice(
      orderCode,
      totalAmount,
      safeItems,
      req.get('x-frontend-origin') || req.get('origin')
    );
    const [orderResult] = await db.promise().query(
      `INSERT INTO orders (order_code, table_number, items_json, total_amount, payment_method, status, customer_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [orderCode, parsedTableNumber, JSON.stringify(safeItems), totalAmount, 'CASHLESS', 'UNCONFIRMED', customerId]
    );
    insertedOrderId = orderResult.insertId;

    await db.promise().query(
      `INSERT INTO order_payment_sessions
       (order_code, order_id, customer_id, payment_session_id, payment_status, payment_link_url, payment_id, payment_type, amount, currency)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        orderCode,
        insertedOrderId,
        customerId,
        invoice.id,
        'PENDING',
        invoice.invoice_url,
        invoice.payment_id || null,
        'INVOICE',
        totalAmount,
        'PHP'
      ]
    );

    return res.status(201).json({
      order_id: insertedOrderId,
      order_code: orderCode,
      total_amount: totalAmount,
      items: safeItems,
      payment_status: 'PENDING',
      invoice_id: invoice.id,
      invoice_url: invoice.invoice_url
    });
  } catch (error) {
    console.error('Could not create Xendit invoice:', {
      message: error.message,
      code: error.code
    });
    if (insertedOrderId !== null) {
      try {
        await db.promise().query('DELETE FROM orders WHERE order_id = ?', [insertedOrderId]);
      } catch (cleanupError) {
        console.error('Could not remove order after checkout setup failed:', cleanupError.message);
      }
    }
    return res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : 'Could not create the online payment invoice.'
    });
  }
});

app.get('/api/payments/xendit/status/:orderCode', async (req, res) => {
  const customerId = getSessionUserId(req);
  if (!customerId) {
    return res.status(401).json({ message: 'Please sign in again to check payment status.' });
  }
  if (!orderPaymentsTableReady) {
    return res.status(503).json({ message: 'Payment storage is not ready. Please try again shortly.' });
  }

  const orderCode = String(req.params.orderCode || '').trim().toUpperCase();
  if (!/^ORD-[A-Z0-9]{6}$/.test(orderCode)) {
    return res.status(400).json({ message: 'The order code is invalid.' });
  }

  try {
    const [paymentRows] = await db.promise().query(
      `SELECT payment_session_id, payment_status, payment_link_url, amount, currency, payment_type
       FROM order_payment_sessions
       WHERE order_code = ? AND customer_id = ?`,
      [orderCode, customerId]
    );
    if (!paymentRows.length) return res.status(404).json({ message: 'Payment invoice not found.' });

    const payment = paymentRows[0];
    if (String(payment.payment_type || '').toUpperCase() !== 'INVOICE') {
      return res.status(409).json({ message: 'This order does not use Xendit invoice checkout.' });
    }

    let paymentStatus = String(payment.payment_status || 'PENDING').toUpperCase();
    if (paymentStatus !== 'PAID' && paymentStatus !== 'EXPIRED') {
      const secretKey = process.env.XENDIT_SECRET_KEY;
      if (!secretKey) {
        return res.status(503).json({ message: 'Online payments are not configured on the server.' });
      }

      const invoiceResponse = await fetch(
        `https://api.xendit.co/v2/invoices/${encodeURIComponent(payment.payment_session_id)}`,
        {
          headers: {
            Authorization: `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`,
            'Content-Type': 'application/json'
          },
          signal: AbortSignal.timeout(10000)
        }
      );
      let invoice = {};
      try {
        invoice = await invoiceResponse.json();
      } catch (error) {
        console.error('Xendit returned an unreadable invoice status response:', error.message);
      }

      if (!invoiceResponse.ok) {
        console.error('Could not fetch Xendit invoice status:', {
          status: invoiceResponse.status,
          code: invoice.error_code || invoice.code || 'UNKNOWN'
        });
        return res.status(502).json({ message: 'Could not check the Xendit invoice status. Please retry.' });
      }

      const responseAmount = Math.round(Number(invoice.amount) * 100);
      const expectedAmount = Math.round(Number(payment.amount) * 100);
      if (String(invoice.id || '') !== String(payment.payment_session_id) ||
          String(invoice.external_id || '').trim().toUpperCase() !== orderCode ||
          !Number.isFinite(responseAmount) || responseAmount !== expectedAmount ||
          String(invoice.currency || '').toUpperCase() !== String(payment.currency || '').toUpperCase()) {
        console.error('Xendit invoice details did not match the stored order:', orderCode);
        return res.status(502).json({ message: 'The Xendit invoice does not match this order.' });
      }

      const invoiceStatus = String(invoice.status || '').toUpperCase();
      paymentStatus = ['PAID', 'SETTLED'].includes(invoiceStatus)
        ? 'PAID'
        : invoiceStatus === 'EXPIRED'
          ? 'EXPIRED'
          : 'PENDING';

      if (paymentStatus !== String(payment.payment_status || '').toUpperCase()) {
        await db.promise().query(
          `UPDATE order_payment_sessions
           SET payment_status = ?, payment_id = COALESCE(?, payment_id)
           WHERE order_code = ? AND customer_id = ? AND payment_type = 'INVOICE'`,
          [paymentStatus, invoice.payment_id || null, orderCode, customerId]
        );
      }
    }

    return res.json({
      order_code: orderCode,
      paid: paymentStatus === 'PAID',
      status: paymentStatus,
      payment_status: paymentStatus,
      invoice_url: payment.payment_link_url,
      amount: Number(payment.amount),
      pointsAwarded: 0,
      pointsBalance: null
    });
  } catch (error) {
    console.error('Could not check Xendit invoice status:', error.message);
    return res.status(error.statusCode || 502).json({
      message: error.statusCode ? error.message : 'Could not check the Xendit invoice status. Please retry.'
    });
  }
});

app.get('/api/payments/:orderCode/status', (req, res) => {
  const customerId = getSessionUserId(req);
  if (!customerId) {
    return res.status(401).json({ message: 'Please sign in again to check payment status.' });
  }
  if (!orderPaymentsTableReady) {
    return res.status(503).json({ message: 'Payment storage is not ready. Please try again shortly.' });
  }

  const orderCode = String(req.params.orderCode || '').trim().toUpperCase();
  db.query(
    `SELECT payment_status, payment_link_url, amount
     FROM order_payment_sessions
     WHERE order_code = ? AND customer_id = ?`,
    [orderCode, customerId],
    (err, results) => {
      if (err) {
        console.error('Could not read payment status:', err.message);
        return res.status(500).json({ message: 'Could not check payment status.' });
      }
      if (!results.length) return res.status(404).json({ message: 'Payment session not found.' });

      return res.json({
        order_code: orderCode,
        payment_status: results[0].payment_status,
        checkout_url: results[0].payment_link_url,
        amount: Number(results[0].amount)
      });
    }
  );
});

app.post('/api/payments/xendit/webhook', async (req, res) => {
  const expectedToken = process.env.XENDIT_CALLBACK_TOKEN || '';
  const receivedToken = req.get('x-callback-token') || '';
  if (!orderPaymentsTableReady || !expectedToken) {
    return res.status(503).json({ message: 'Payment webhook is not ready.' });
  }
  const expectedBytes = Buffer.from(expectedToken);
  const receivedBytes = Buffer.from(receivedToken);
  if (expectedBytes.length !== receivedBytes.length ||
      !crypto.timingSafeEqual(expectedBytes, receivedBytes)) {
    return res.status(401).json({ message: 'Invalid webhook token.' });
  }

  const event = String(req.body?.event || '');
  const data = req.body?.data || {};
  const orderCode = String(data.reference_id || '').trim().toUpperCase();
  const sessionId = String(data.payment_session_id || '').trim();
  const sessionStatus = String(data.status || '').toUpperCase();
  const isPaid = event === 'payment_session.completed' && sessionStatus === 'COMPLETED';
  const isExpired = event === 'payment_session.expired' && sessionStatus === 'EXPIRED';
  if (!orderCode || !sessionId || (!isPaid && !isExpired)) {
    return res.status(200).json({ received: true, ignored: true });
  }

  const updatePayment = async (sql, params, verifyPaidSession = false) => {
    try {
      const [result] = await db.promise().query(sql, params);
      if (verifyPaidSession) {
        const [matchingSessions] = await db.promise().query(
          `SELECT payment_status FROM order_payment_sessions
           WHERE order_code = ? AND payment_session_id = ? AND payment_type = 'SESSION'
             AND amount = ? AND currency = ?`,
          [orderCode, sessionId, Number(data.amount), String(data.currency || '').toUpperCase()]
        );
        if (!matchingSessions.length ||
            String(matchingSessions[0].payment_status || '').toUpperCase() !== 'PAID') {
          console.warn('Xendit payment event did not match a paid session:', orderCode);
          return res.status(200).json({ received: true, ignored: true });
        }
      } else if (result.affectedRows === 0) {
        console.warn('Xendit payment event did not match a pending session:', orderCode);
      }
      return res.status(200).json({ received: true });
    } catch (error) {
      console.error('Could not apply Xendit payment update:', error.message);
      return res.status(error.statusCode || 500).json({
        message: error.statusCode ? error.message : 'Could not update payment status.'
      });
    }
  };

  if (isPaid) {
    const paidAmount = Number(data.amount);
    const currency = String(data.currency || '').toUpperCase();
    if (!Number.isFinite(paidAmount) || currency !== 'PHP') {
      return res.status(200).json({ received: true, ignored: true });
    }
    return updatePayment(
      `UPDATE order_payment_sessions
       SET payment_status = 'PAID', payment_id = ?
       WHERE order_code = ? AND payment_session_id = ? AND amount = ? AND currency = ?
         AND payment_type = 'SESSION' AND payment_status <> 'PAID'`,
      [String(data.payment_id || ''), orderCode, sessionId, paidAmount, currency],
      true
    );
  }

  return updatePayment(
    `UPDATE order_payment_sessions
     SET payment_status = 'EXPIRED'
     WHERE order_code = ? AND payment_session_id = ? AND payment_type = 'SESSION' AND payment_status <> 'PAID'`,
    [orderCode, sessionId]
  );
});

// ------------------------------------------------------------------
// GET ALL ACTIVE ORDERS (FOR ADMIN & CASHIER "ALL ORDERS" BOARD)
// ------------------------------------------------------------------
app.delete('/api/admin/tables/:tableNumber/reset', async (req, res) => {
  const tableNumber = Number(req.params.tableNumber);
  if (!Number.isInteger(tableNumber) || tableNumber < 1 || tableNumber > 20) {
    return res.status(400).json({ message: 'Table number must be between 1 and 20.' });
  }

  const userId = getSessionUserId(req);
  if (!userId) {
    return res.status(401).json({ message: 'Please sign in again as an admin to reset table occupancy.' });
  }

  try {
    await getActiveAdmin(userId);
    const [result] = await db.promise().query(
      `UPDATE orders
       SET status = 'CANCELLED'
       WHERE table_number = ?
         AND UPPER(TRIM(status)) IN ('READY', 'PREPARING', 'SERVED')`,
      [tableNumber]
    );
    return res.json({
      message: `Table ${tableNumber} occupancy reset.`,
      cancelledCount: result.affectedRows
    });
  } catch (error) {
    console.error(`Could not reset occupancy for table ${tableNumber}:`, error);
    return res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : 'Could not reset table occupancy.'
    });
  }
});

app.get('/api/orders', (req, res) => {
  const includeCompleted = req.query.includeCompleted === 'true';
  const sql = includeCompleted
    ? 'SELECT * FROM orders ORDER BY created_at DESC'
    : "SELECT * FROM orders WHERE UPPER(TRIM(status)) NOT IN ('UNCONFIRMED', 'COMPLETED') ORDER BY created_at DESC";
  db.query(sql, (err, results) => {
    if (err) return res.status(500).json({ message: 'Database error.' });
    sendFormattedOrders(results, res);
  });
});

app.get('/api/customer/orders', (req, res) => {
  if (!requireLoyaltyStorage(res)) return;
  const customerId = getSessionUserId(req);
  const numericCustomerId = Number(customerId);
  if (!customerId || !Number.isSafeInteger(numericCustomerId) || numericCustomerId <= 0) {
    return res.status(401).json({ message: 'Please sign in again to view your orders.' });
  }
  if (!orderPaymentsTableReady) {
    return res.status(503).json({ message: 'Order storage is not ready. Please try again shortly.' });
  }

  db.query(
    `SELECT DISTINCT o.*
     FROM orders o
     LEFT JOIN order_payment_sessions p ON p.order_code = o.order_code
     WHERE o.customer_id = ? OR p.customer_id = ?
     ORDER BY o.created_at DESC`,
    [numericCustomerId, customerId],
    (err, results) => {
      if (err) {
        console.error('Could not load account orders:', err.message);
        return res.status(500).json({ message: 'Could not load your order history.' });
      }
      sendFormattedOrders(results, res);
    });
});

// ------------------------------------------------------------------
// CREATE ORDER (SAVES AS 'UNCONFIRMED' UNTIL CASHIER SCANS & CONFIRMS)
// ------------------------------------------------------------------
app.post('/api/orders', async (req, res) => {
  if (!requireLoyaltyStorage(res)) return;
  const customerId = getSessionUserId(req);
  if (!customerId) return res.status(401).json({ message: 'Please sign in again before placing an order.' });

  const { order_code, table_number, items, payment_method } = req.body;
  const parsedTableNumber = Number(table_number);
  const hasTableNumber = table_number !== null && table_number !== undefined && table_number !== '';
  const storedTableNumber = hasTableNumber &&
    Number.isInteger(parsedTableNumber) &&
    (parsedTableNumber === 0 || (parsedTableNumber >= 1 && parsedTableNumber <= 20))
    ? parsedTableNumber
    : 1;
  const requestedOrderCode = typeof order_code === 'string' ? order_code.trim().toUpperCase() : '';
  const generatedSuffix = Math.random().toString(36).slice(2, 8).padEnd(6, '0').toUpperCase();
  const orderCode = /^ORD-[A-Z0-9]{6}$/.test(requestedOrderCode)
    ? requestedOrderCode
    : `ORD-${generatedSuffix}`;
  if (String(payment_method || 'CASH').toUpperCase() !== 'CASH') {
    return res.status(400).json({ message: 'Use hosted checkout for cashless orders.' });
  }

  try {
    await getActiveCustomer(customerId);
    const storedItems = await prepareOrderItems(items);
    const { pointsCost } = getOrderLoyaltyTotals(storedItems);
    await ensureCustomerCanRedeem(customerId, pointsCost);
    const totalAmount = Math.round(
      storedItems.reduce((total, item) => total + item.price * item.quantity, 0) * 100
    ) / 100;
    const [result] = await db.promise().query(
      `INSERT INTO orders (order_code, table_number, items_json, total_amount, payment_method, status, customer_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [orderCode, storedTableNumber, JSON.stringify(storedItems), totalAmount, 'CASH', 'UNCONFIRMED', customerId]
    );

    res.status(201).json({
      message: 'Order QR generated!',
      order_id: result.insertId,
      order_code: orderCode,
      total_amount: totalAmount,
      items: storedItems
    });
  } catch (error) {
    console.error('Error saving customer order:', error);
    res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : 'Failed to create order.'
    });
  }
});

// ------------------------------------------------------------------
// LOOKUP ORDER BY SCANNED QR CODE (FOR ORDER SUMMARY REVIEW SCREEN)
// ------------------------------------------------------------------
app.get('/api/orders/code/:code', (req, res) => {
  const normalizedCode = String(req.params.code || '').trim().toUpperCase();
  if (!normalizedCode) {
    return res.status(400).json({ message: 'Order code is required.' });
  }

  const sql = `
    SELECT order_id, order_code, table_number, items_json, total_amount, payment_method, created_at, status
    FROM orders
    WHERE UPPER(TRIM(order_code)) = ?
    LIMIT 1
  `;

  loyaltyPool.query(sql, [normalizedCode], (err, results) => {
    if (err) return res.status(500).json({ message: 'Database error.' });
    if (!results || results.length === 0) {
      return res.status(404).json({ message: 'Order code not found.' });
    }

    const order = results[0];
    const status = String(order.status || 'UNCONFIRMED').trim().toUpperCase();
    if (status === 'COMPLETED') {
      return res.status(410).json({ message: 'This order is complete and its QR code is no longer valid.' });
    }

    const createdAt = new Date(order.created_at).getTime();
    if (!Number.isFinite(createdAt) || Date.now() >= createdAt + ORDER_QR_TTL_MS) {
      return res.status(410).json({ message: 'This order QR code has expired.' });
    }

    const parsedItems = parseItemsJson(order.items_json);
    const baseOrder = {
      id: order.order_id,
      orderCode: order.order_code,
      tableNumber: order.table_number,
      items: parsedItems,
      totalAmount: order.total_amount,
      paymentMethod: order.payment_method || 'CASH',
      createdAt: order.created_at,
      status
    };

    // Patakbuhin nang sabay ang image hydration at payment details
    let hydratedItems = parsedItems;
    let paymentOrder = baseOrder;
    let doneCount = 0;
    let responded = false;

    const finishStep = (errorObj) => {
      if (responded) return;
      if (errorObj) {
        responded = true;
        console.error('Could not load order details:', errorObj.message);
        return res.status(500).json({ message: 'Could not load order details.' });
      }
      doneCount += 1;
      if (doneCount === 2) {
        responded = true;
        res.json({
          ...paymentOrder,
          items: hydratedItems
        });
      }
    };

    attachProductImages(parsedItems, (itemsWithImages) => {
      hydratedItems = itemsWithImages;
      finishStep(null);
    });

    attachPaymentDetails([baseOrder], (paymentErr, ordersWithPayments) => {
      if (paymentErr) return finishStep(paymentErr);
      paymentOrder = ordersWithPayments[0] || baseOrder;
      finishStep(null);
    });
  });
});

// ------------------------------------------------------------------
// CONFIRM SCANNED ORDER (MOVES FROM 'UNCONFIRMED' TO 'READY' / ACTIVE)
// ------------------------------------------------------------------
app.patch('/api/orders/:id/confirm', async (req, res) => {
  if (!requireLoyaltyStorage(res)) return;
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    return res.status(400).json({ message: 'A valid order ID is required.' });
  }

  let connection;
  try {
    connection = await loyaltyPool.promise().getConnection();
    await connection.beginTransaction();

    const [orders] = await connection.query(
      'SELECT order_id, order_code, customer_id, items_json, payment_method, status FROM orders WHERE order_id = ? FOR UPDATE',
      [orderId]
    );
    if (!orders.length) throw createRouteError(404, 'Order not found.');
    const order = orders[0];
    let customerId = Number(order.customer_id) || null;

    if (String(order.status || '').toUpperCase() !== 'UNCONFIRMED') {
      const [transactions] = await connection.query(
        'SELECT transaction_type, points FROM customer_loyalty_transactions WHERE order_id = ?',
        [orderId]
      );
      if (!customerId) {
        const [payments] = await connection.query(
          'SELECT customer_id FROM order_payment_sessions WHERE order_code = ?',
          [order.order_code]
        );
        customerId = Number(payments[0]?.customer_id) || null;
      }
      const [balances] = customerId
        ? await connection.query('SELECT points_balance FROM customer_loyalty_balances WHERE user_id = ?', [customerId])
        : [[]];
      await connection.commit();
      return res.json({
        message: 'Order was already accepted.',
        alreadyConfirmed: true,
        pointsAwarded: Number(transactions.find(entry => entry.transaction_type === 'EARN')?.points || 0),
        pointsRedeemed: Number(transactions.find(entry => entry.transaction_type === 'REDEEM')?.points || 0),
        pointsBalance: Number(balances[0]?.points_balance || 0)
      });
    }

    if (String(order.payment_method || '').toUpperCase() === 'CASHLESS') {
      if (!orderPaymentsTableReady) {
        throw createRouteError(503, 'Payment verification is unavailable. Try again shortly.');
      }
      const [payments] = await connection.query(
        'SELECT customer_id, payment_status FROM order_payment_sessions WHERE order_code = ?',
        [order.order_code]
      );
      if (!payments.length || String(payments[0].payment_status || '').toUpperCase() !== 'PAID') {
        throw createRouteError(402, 'This online order cannot be confirmed until payment is verified.');
      }
      customerId = customerId || Number(payments[0].customer_id) || null;
    }

    const loyaltyResult = await applyOrderLoyaltyInTransaction(connection, {
      ...order,
      customer_id: customerId
    });

    const [updateResult] = await connection.query(
      "UPDATE orders SET status = 'READY' WHERE order_id = ? AND UPPER(status) = 'UNCONFIRMED'",
      [orderId]
    );
    if (updateResult.affectedRows !== 1) {
      throw createRouteError(409, 'This order has already been accepted.');
    }

    await connection.commit();
    res.json({
      message: 'Order confirmed and added to active orders!',
      pointsAwarded: loyaltyResult.pointsAwarded,
      pointsRedeemed: loyaltyResult.pointsRedeemed,
      pointsBalance: loyaltyResult.pointsBalance
    });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Could not roll back loyalty confirmation:', rollbackError.message);
      }
    }
    console.error('Error confirming order:', error);
    res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : 'Failed to confirm order.'
    });
  } finally {
    connection?.release();
  }
});

// ------------------------------------------------------------------
// UPDATE ORDER STATUS (READY / SERVED / COMPLETED)
// ------------------------------------------------------------------
app.patch('/api/orders/:id/status', async (req, res) => {
  const nextStatus = String(req.body.status || '').toUpperCase();
  if (!['SERVED', 'COMPLETED'].includes(nextStatus)) {
    return res.status(400).json({ message: 'Invalid order status.' });
  }

  try {
    const [orders] = await db.promise().query(
      'SELECT status FROM orders WHERE order_id = ?',
      [req.params.id]
    );
    if (!orders.length) return res.status(404).json({ message: 'Order not found.' });
    const currentStatus = String(orders[0].status || '').toUpperCase();
    if (currentStatus === 'UNCONFIRMED') {
      return res.status(409).json({ message: 'Order must be accepted by the cashier before its status can change.' });
    }
    if (currentStatus === nextStatus) {
      return res.json({ message: `Order is already ${nextStatus}.`, affectedRows: 0 });
    }

    const [updateResult] = await db.promise().query(
      `UPDATE orders
       SET status = ?,
           completed_at = CASE
             WHEN ? = 'COMPLETED' THEN COALESCE(completed_at, CURRENT_TIMESTAMP)
             ELSE NULL
           END
       WHERE order_id = ? AND UPPER(status) <> 'UNCONFIRMED'`,
      [nextStatus, nextStatus, req.params.id]
    );
    if (updateResult.affectedRows !== 1) {
      return res.status(409).json({ message: 'Order status changed before the update completed. Refresh and try again.' });
    }
    res.json({ message: `Order updated to ${nextStatus}`, affectedRows: 1 });
  } catch (error) {
    console.error('Error updating order status:', error);
    res.status(500).json({ message: 'Failed to update order status.' });
  }
});

// ------------------------------------------------------------------
// START SERVER
// ------------------------------------------------------------------
const PORT = 3000;
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
