// Create a portal user.
//   npm run user:create -- --email doc@example.com --name "Dr. Jane Doe" --role medical_director
// Prompts for anything not given; the password is always prompted (hidden) unless PORTAL_USER_PASSWORD is set.
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { createUser, MIN_PASSWORD_LENGTH, ROLES, type Role } from '../src/auth.ts';
import { openDb } from '../src/db.ts';

const { values } = parseArgs({
  options: { email: { type: 'string' }, name: { type: 'string' }, role: { type: 'string' }, db: { type: 'string' } },
});

const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });

async function ask(question: string, hidden = false): Promise<string> {
  if (!hidden) return (await rl.question(question)).trim();
  // Mute echo while the password is typed.
  const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
  const original = out._writeToOutput;
  process.stdout.write(question);
  out._writeToOutput = (s: string) => {
    if (s.includes('\n') || s.includes('\r')) original.call(rl, '\n');
  };
  try {
    return await rl.question('');
  } finally {
    out._writeToOutput = original;
  }
}

try {
  const email = values.email ?? (await ask('Email: '));
  const name = values.name ?? (await ask('Full name: '));
  const role = (values.role ?? (await ask(`Role (${ROLES.join(' | ')}): `))) as Role;
  let password = process.env.PORTAL_USER_PASSWORD ?? '';
  if (!password) {
    password = await ask(`Password (min ${MIN_PASSWORD_LENGTH} characters): `, true);
    if ((await ask('Repeat password: ', true)) !== password) throw new Error('Passwords do not match');
  }
  const db = openDb(values.db ?? process.env.DATABASE_PATH ?? './data/portal.db');
  const id = await createUser(db, { email, name, role, password });
  db.close();
  console.log(`Created user #${id} ${email.trim().toLowerCase()} (${role})`);
} catch (err) {
  console.error(`user:create failed: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  rl.close();
}
