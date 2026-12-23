import { neon } from '@neondatabase/serverless';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is not set");
const sql = neon(databaseUrl);

async function main() {
  const rows = await sql`SELECT id, title, version, created_at FROM resumes ORDER BY created_at DESC LIMIT 5`;
  console.log('Recent resumes in Neon database:');
  console.table(rows);
}

main().catch(console.error);
