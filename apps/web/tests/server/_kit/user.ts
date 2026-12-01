import { sql } from "./database";

// Reset by deleting the `user` row: every per-user table cascades from it, so no per-table list can
// go stale. Tests in one file share a database, so each file resets its users in `beforeEach`.
export const freshUser = async (userId: string): Promise<string> => {
  await sql('DELETE FROM "user" WHERE id = ?', userId);
  await sql(
    'INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, false, now(), now())',
    userId,
    userId,
    `${userId}@example.test`,
  );
  return userId;
};

export const otherUser = (userId: string) => `${userId}-other`;
