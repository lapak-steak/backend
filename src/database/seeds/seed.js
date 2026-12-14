const bcrypt = require('bcryptjs');
const { Client } = require('pg');
const env = require('../../config/env');
const logger = require('../../config/logger');
const { buildPgSslConfig } = require('../../config/dbSsl');
const { DS_INGREDIENTS, DS_MENUS, buildStarterBatches } = require('./dsMasterData');

const SALT_ROUNDS = 10;
const ALLOWED_SEED_MODES = new Set(['demo', 'production']);

function resolveSeedMode(rawMode = process.env.SEED_MODE) {
  const normalized = String(rawMode || 'demo').trim().toLowerCase();
  if (!ALLOWED_SEED_MODES.has(normalized)) {
    throw new Error(
      `SEED_MODE tidak valid ("${rawMode}"). Gunakan "demo" atau "production".`,
    );
  }
  return normalized;
}

async function ensureUser(client, { username, email, password, full_name, role, updated_by = null }) {
  const existing = await client.query(
    'SELECT id FROM users WHERE LOWER(username) = LOWER($1)',
    [username],
  );
  if (existing.rows.length > 0) {
    return { id: existing.rows[0].id, created: false };
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  const inserted = await client.query(
    `INSERT INTO users (username, email, password_hash, full_name, role, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [username, email, passwordHash, full_name, role, updated_by],
  );
  return { id: inserted.rows[0].id, created: true };
}

async function ensureIngredient(client, item, ownerId) {
  const existing = await client.query(
    'SELECT id FROM ingredients WHERE LOWER(name) = LOWER($1) AND is_active = true',
    [item.name],
  );
  if (existing.rows.length > 0) {
    return { id: existing.rows[0].id, created: false };
  }

  const inserted = await client.query(
    `INSERT INTO ingredients (
       name, category, base_unit, shelf_life_days,
       min_stock_threshold, default_unit_cost, storage_location, default_supplier, updated_by
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      item.name,
      item.category,
      item.base_unit,
      item.shelf_life_days,
      item.min_stock_threshold,
      item.default_unit_cost,
      item.storage_location,
      item.default_supplier,
      ownerId,
    ],
  );
  return { id: inserted.rows[0].id, created: true };
}

async function ensureMenu(client, menu, ownerId) {
  const existing = await client.query(
    'SELECT id FROM menus WHERE LOWER(name) = LOWER($1) AND is_active = true',
    [menu.name],
  );
  if (existing.rows.length > 0) {
    return { id: existing.rows[0].id, created: false };
  }

  const inserted = await client.query(
    `INSERT INTO menus (name, category, price, image_url, options, updated_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)
     RETURNING id`,
    [
      menu.name,
      menu.category,
      menu.price,
      menu.image_url,
      menu.options ? JSON.stringify(menu.options) : null,
      ownerId,
    ],
  );
  return { id: inserted.rows[0].id, created: true };
}

async function seedDatabase() {
  const connectionString = env.directUrl || env.databaseUrl;
  if (!connectionString) {
    throw new Error('DIRECT_URL atau DATABASE_URL belum dikonfigurasi pada file .env');
  }

  const seedMode = resolveSeedMode(process.env.SEED_MODE);
  const ownerPassword = String(process.env.SEED_OWNER_PASSWORD || '').trim();
  const staffPassword = String(process.env.SEED_STAFF_PASSWORD || '').trim();

  if (ownerPassword.length < 8) {
    throw new Error(
      'SEED_OWNER_PASSWORD wajib diisi di environment (minimal 8 karakter) sebelum menjalankan seed',
    );
  }
  if (seedMode === 'demo' && staffPassword.length < 8) {
    throw new Error(
      'SEED_STAFF_PASSWORD wajib diisi di environment (minimal 8 karakter) pada SEED_MODE=demo',
    );
  }

  const client = new Client({
    connectionString,
    ssl: buildPgSslConfig(connectionString),
  });

  await client.connect();

  try {
    await client.query('BEGIN');

    const owner = await ensureUser(client, {
      username: 'yulia',
      email: 'yulia@lapaksteak.example.com',
      password: ownerPassword,
      full_name: 'Yulia Agustin',
      role: 'owner',
    });

    let staffCreated = 0;
    if (seedMode === 'demo') {
      const staff = await ensureUser(client, {
        username: 'budi',
        email: null,
        password: staffPassword,
        full_name: 'Budi Santoso',
        role: 'staff',
        updated_by: owner.id,
      });
      staffCreated = Number(staff.created);
    }

    const ingredientMap = new Map();
    let ingredientsCreated = 0;

    for (const item of DS_INGREDIENTS) {
      const result = await ensureIngredient(client, item, owner.id);
      ingredientMap.set(item.name, { ...item, id: result.id });
      if (result.created) ingredientsCreated += 1;
    }

    let menusCreated = 0;
    let recipesCreated = 0;

    for (const menu of DS_MENUS) {
      const result = await ensureMenu(client, menu, owner.id);
      if (result.created) menusCreated += 1;

      for (const recipe of menu.recipes) {
        const ingredient = ingredientMap.get(recipe.ingredientName);
        if (!ingredient) continue;

        const recipeRes = await client.query(
          `INSERT INTO menu_recipes (menu_id, ingredient_id, qty_per_portion)
           VALUES ($1, $2, $3)
           ON CONFLICT (menu_id, ingredient_id) DO NOTHING
           RETURNING id`,
          [result.id, ingredient.id, recipe.qty_per_portion],
        );
        if (recipeRes.rows.length > 0) recipesCreated += 1;
      }
    }

    let batchesCreated = 0;
    if (seedMode === 'demo') {
      const batchCountRes = await client.query('SELECT COUNT(*)::int AS count FROM stock_batches');

      if (batchCountRes.rows[0].count === 0) {
        const starterBatches = buildStarterBatches();

        for (const entry of starterBatches) {
          const ingredient = ingredientMap.get(entry.name);
          if (!ingredient) continue;

          const batchRes = await client.query(
            `INSERT INTO stock_batches (
               ingredient_id, initial_qty, remaining_qty, unit_cost,
               received_at, expired_at, created_by
             )
             VALUES (
               $1, $2, $2, $3,
               NOW() - ($4 * INTERVAL '1 day'),
               NOW() + (($5 - $4) * INTERVAL '1 day'),
               $6
             )
             RETURNING id`,
            [
              ingredient.id,
              entry.qty,
              ingredient.default_unit_cost,
              entry.daysAgo,
              entry.shelfDays,
              owner.id,
            ],
          );

          await client.query(
            `INSERT INTO stock_mutations (
               ingredient_id, batch_id, type, qty, source, notes, created_by
             )
             VALUES ($1, $2, 'in', $3, 'manual', $4, $5)`,
            [ingredient.id, batchRes.rows[0].id, entry.qty, entry.notes, owner.id],
          );
          batchesCreated += 1;
        }
      }
    }

    await client.query('COMMIT');

    logger.info(
      {
        seedMode,
        usersCreated: Number(owner.created) + staffCreated,
        ingredientsCreated,
        menusCreated,
        recipesCreated,
        batchesCreated,
      },
      'Database seed completed (idempotent)',
    );
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  seedDatabase().catch((err) => {
    logger.error({ err }, 'Database seed failed');
    process.exit(1);
  });
}

module.exports = {
  resolveSeedMode,
  seedDatabase,
};
