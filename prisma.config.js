// Prisma CLI configuration (Prisma 7 reads the connection URL from here, no longer from schema.prisma).
// Prisma 7 no longer loads .env itself; this keeps `pnpm exec prisma ...` reading it as before. A variable already
// set in the environment (CI, a container) wins over the file.
import 'dotenv/config';
import { defineConfig } from 'prisma/config';

const url = process.env.DATABASE_URL;

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // `prisma generate` and `prisma validate` need no database, so the image build runs without DATABASE_URL.
  // Commands that do (migrate, db push, db execute, migrate diff --from-config-datasource) refuse to run without it.
  ...(url ? { datasource: { url } } : {})
});
