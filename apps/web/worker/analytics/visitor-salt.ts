let cachedSalt: { day: string; salt: string } | null = null;

function generateRandomSalt(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function previousUtcDay(day: string): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

export async function getDailyVisitorSalt(db: D1Database, day: string): Promise<string> {
  if (cachedSalt && cachedSalt.day === day) {
    return cachedSalt.salt;
  }

  const candidate = generateRandomSalt();
  const yesterday = previousUtcDay(day);
  const results = await db.batch<{ salt: string }>([
    db
      .prepare("INSERT OR IGNORE INTO visitor_salts (day, salt) VALUES (?, ?)")
      .bind(day, candidate),
    db.prepare("SELECT salt FROM visitor_salts WHERE day = ?").bind(day),
    db.prepare("DELETE FROM visitor_salts WHERE day < ?").bind(yesterday),
  ]);

  const salt = results[1]?.results?.[0]?.salt;
  if (!salt) {
    throw new Error(`Visitor salt unavailable for ${day}`);
  }

  cachedSalt = { day, salt };
  return salt;
}

export function resetVisitorSaltCacheForTests(): void {
  cachedSalt = null;
}
