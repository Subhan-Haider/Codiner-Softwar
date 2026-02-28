// db.ts
import {
  type BetterSQLite3Database,
  drizzle,
} from "drizzle-orm/better-sqlite3";
import Database from "better-sqlite3";
import * as baseSchema from "./schema";
import * as paikeSchema from "./schema-paike";
const schema = { ...baseSchema, ...paikeSchema };
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import path from "node:path";
import fs from "node:fs";
import { getCodinerAppPath, getUserDataPath } from "../paths/paths";
import log from "electron-log";

const logger = log.scope("db");

// Database connection factory
let _db: ReturnType<typeof drizzle> | null = null;

/**
 * Get the database path based on the current environment
 */
export function getDatabasePath(): string {
  return path.join(getUserDataPath(), "sqlite.db");
}

/**
 * Initialize the database connection
 */
export function initializeDatabase(): BetterSQLite3Database<typeof schema> & {
  $client: Database.Database;
} {
  if (_db) return _db as any;

  const dbPath = getDatabasePath();
  logger.log("Initializing database at:", dbPath);

  // Check if the database file exists and remove it if it has issues
  try {
    if (fs.existsSync(dbPath)) {
      const stats = fs.statSync(dbPath);
      if (stats.size < 100) {
        logger.log("Database file exists but may be corrupted. Removing it...");
        fs.unlinkSync(dbPath);
      }
    }
  } catch (error) {
    logger.error("Error checking database file:", error);
  }

  fs.mkdirSync(getUserDataPath(), { recursive: true });
  fs.mkdirSync(getCodinerAppPath("."), { recursive: true });

  const sqlite = new Database(dbPath, { timeout: 10000 });
  sqlite.pragma("foreign_keys = ON");

  // Emergency patch for missing columns that cause crashes
  try {
    const tableInfo = sqlite.prepare("PRAGMA table_info(apps)").all() as any[];
    const columns = (tableInfo as { name: string }[]).map((c) => c.name);

    if (!columns.includes("vercel_team_slug")) {
      logger.log("Emergency patch: Adding vercel_team_slug to apps table");
      sqlite.prepare("ALTER TABLE apps ADD COLUMN vercel_team_slug TEXT").run();
    }
    if (!columns.includes("firebase_api_key")) {
      logger.log("Emergency patch: Adding firebase_api_key to apps table");
      sqlite.prepare("ALTER TABLE apps ADD COLUMN firebase_api_key TEXT").run();
    }
    // Also check for other recently added columns to be safe
    if (!columns.includes("docker_config")) {
      sqlite.prepare("ALTER TABLE apps ADD COLUMN docker_config TEXT").run();
    }
    if (!columns.includes("seo_metadata")) {
      sqlite.prepare("ALTER TABLE apps ADD COLUMN seo_metadata TEXT").run();
    }
  } catch (error) {
    logger.error("Failed to run emergency column patch:", error);
  }

  _db = drizzle(sqlite, { schema });

  // Bootstrap migration tracking for databases that existed before Drizzle migrations
  // were introduced. Without this, migrate() would try to re-run migration 0000
  // (CREATE TABLE apps) on an existing database, fail, and never reach migration 0005
  // which creates the language_model_providers table.
  //
  // The checkpoint values below correspond to migration 0004_flawless_jigsaw:
  // hash = sha256 of 0004_flawless_jigsaw.sql, created_at = journal "when" timestamp.
  const MIGRATION_0004_HASH =
    "8433dd3066c22d076355284235b3efa23fa7eeec69000b4880b795aaabf26b63";
  const MIGRATION_0004_TIMESTAMP = 1746556241557;

  try {
    const appsTableExists = sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='apps'",
      )
      .get();

    if (appsTableExists) {
      sqlite
        .prepare(
          `CREATE TABLE IF NOT EXISTS __drizzle_migrations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            hash text NOT NULL,
            created_at numeric
          )`,
        )
        .run();

      const lastMigration = sqlite
        .prepare(
          "SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1",
        )
        .get() as { created_at: number } | undefined;

      if (!lastMigration) {
        // Apps table exists but no migration history: bootstrap with migration 0004
        // so that Drizzle only runs migrations 0005+ (which create language_model_providers etc.)
        sqlite
          .prepare(
            "INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)",
          )
          .run(MIGRATION_0004_HASH, MIGRATION_0004_TIMESTAMP);
        logger.log("Bootstrapped migration tracking for pre-existing database");
      }
    }
  } catch (error) {
    logger.error("Failed to bootstrap migration tracking:", error);
  }

  try {
    const migrationsFolder = path.join(__dirname, "..", "..", "drizzle");
    if (!fs.existsSync(migrationsFolder)) {
      logger.error("Migrations folder not found:", migrationsFolder);
    } else {
      logger.log("Running migrations from:", migrationsFolder);
      migrate(_db, { migrationsFolder });
    }
  } catch (error) {
    logger.error("Migration error:", error);
  }

  return _db as any;
}

/**
 * Get the database instance (auto-initializes if needed)
 */
export function getDb(): BetterSQLite3Database<typeof schema> & {
  $client: Database.Database;
} {
  if (!_db) {
    logger.log("Database not initialized, auto-initializing...");
    initializeDatabase();
  }

  const sqlite = (_db as any).$client || (_db as any).session?.client;
  if (sqlite && !sqlite.open) {
    logger.error("Database connection is closed. Re-initializing...");
    _db = null;
    return initializeDatabase();
  }

  return _db as any;
}

export const db = new Proxy({} as any, {
  get(target, prop) {
    try {
      const database = getDb();
      return database[prop as keyof typeof database];
    } catch (error) {
      logger.error(`Error accessing database property "${String(prop)}":`, error);
      throw error;
    }
  },
}) as BetterSQLite3Database<typeof schema> & {
  $client: Database.Database;
};
