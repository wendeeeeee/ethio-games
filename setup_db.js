const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = 'https://ujxkeexvkejaryjmyqdz.supabase.co';
const SERVICE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InVqeGtlZXh2a2VqYXJ5am15cWR6Iiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTc5NTIyMTYxMCwiZXhwIjoyMTEwNzk3NjEwfQ.iNS0BLc4GTUEBvSdujEXAWh6xMaKWvkZHFSuy6SB81A';

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  db: { schema: 'public' }
});

const statements = [
  // Create users table
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT 'Player',
    phone TEXT DEFAULT '',
    balance INTEGER NOT NULL DEFAULT 1000,
    locked INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  // Create transactions table
  `CREATE TABLE IF NOT EXISTS transactions (
    id SERIAL PRIMARY KEY,
    user_id TEXT NOT NULL,
    type TEXT NOT NULL,
    amount INTEGER NOT NULL DEFAULT 0,
    room_id TEXT DEFAULT NULL,
    description TEXT DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  // Create deposits table (tracks deposit requests with transaction IDs)
  `CREATE TABLE IF NOT EXISTS deposits (
    id SERIAL PRIMARY KEY,
    user_id TEXT NOT NULL,
    amount INTEGER NOT NULL DEFAULT 0,
    method TEXT NOT NULL DEFAULT 'telebirr',
    transaction_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    admin_note TEXT DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reviewed_at TIMESTAMPTZ DEFAULT NULL
  )`,
  // Create withdrawals table
  `CREATE TABLE IF NOT EXISTS withdrawals (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    user_name TEXT DEFAULT '',
    user_phone TEXT DEFAULT '',
    amount INTEGER NOT NULL DEFAULT 0,
    method TEXT NOT NULL DEFAULT 'telebirr',
    account_number TEXT NOT NULL,
    account_name TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'PENDING',
    payout_txn_id TEXT DEFAULT '',
    admin_note TEXT DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reviewed_at TIMESTAMPTZ DEFAULT NULL
  )`,
  // Indexes
  `CREATE INDEX IF NOT EXISTS idx_transactions_user_id ON transactions(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone)`,
  `CREATE INDEX IF NOT EXISTS idx_deposits_user_id ON deposits(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_deposits_status ON deposits(status)`,
  `CREATE INDEX IF NOT EXISTS idx_deposits_transaction_id ON deposits(transaction_id)`,
  `CREATE INDEX IF NOT EXISTS idx_withdrawals_user_id ON withdrawals(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status)`
];

(async () => {
  for (const sql of statements) {
    const { data, error } = await supabase.rpc('exec_raw_sql', { sql_query: sql });
    if (error) {
      console.log('RPC failed, trying direct approach...');
      break;
    }
    console.log('OK:', sql.substring(0, 60));
  }

  // Check if users and withdrawals tables exist
  const { data: testData, error: testErr } = await supabase.from('users').select('count').limit(1);
  const { error: wdErr } = await supabase.from('withdrawals').select('id').limit(1);
  if ((testErr && testErr.message.includes('Could not find')) || (wdErr && wdErr.message.includes('Could not find'))) {
    console.log('\n=====================================================');
    console.log('Missing table(s)! Please run this SQL in Supabase Dashboard:');
    console.log('Go to: https://supabase.com/dashboard/project/ujxkeexvkejaryjmyqdz/sql/new');
    console.log('=====================================================\n');
    console.log('Paste this SQL:\n');
    console.log(statements.join(';\n\n') + ';');
  } else {
    console.log('All tables exist (including withdrawals)! Test result:', testData);
  }

  process.exit(0);
})();
