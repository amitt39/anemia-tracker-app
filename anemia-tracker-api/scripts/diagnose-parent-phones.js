#!/usr/bin/env node

require("dotenv").config();

const { Pool } = require("pg");
const {
  isMissingContactPlaceholder,
  isValidPhoneNumber,
  normalizePhoneNumber,
} = require("../otp");

async function diagnose(pool) {
  const result = await pool.query(
    "SELECT parent_id, phone_number FROM parents ORDER BY parent_id",
  );
  let invalid = 0;
  let placeholders = 0;
  let canonical = 0;
  let nonCanonicalValid = 0;
  const canonicalNumbers = new Map();

  for (const row of result.rows) {
    const logicalPhone = row.phone_number.replace(/[^0-9+]/g, "");
    canonicalNumbers.set(
      logicalPhone,
      (canonicalNumbers.get(logicalPhone) || 0) + 1,
    );

    if (isMissingContactPlaceholder(row.phone_number)) {
      placeholders += 1;
      continue;
    }

    if (!isValidPhoneNumber(row.phone_number)) {
      invalid += 1;
      continue;
    }

    const normalized = normalizePhoneNumber(row.phone_number);
    if (row.phone_number === normalized) canonical += 1;
    else nonCanonicalValid += 1;
  }

  return {
    total: result.rows.length,
    canonical,
    nonCanonicalValid,
    placeholders,
    invalid,
    canonicalDuplicates: [...canonicalNumbers.values()].filter((count) => count > 1).length,
  };
}

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const result = await diagnose(pool);
    console.log(`Parent phone records checked: ${result.total}`);
    console.log(`Canonical Indian mobile records: ${result.canonical}`);
    console.log(`Valid but non-canonical records: ${result.nonCanonicalValid}`);
    console.log(`Missing-contact placeholders: ${result.placeholders}`);
    console.log(`Records failing the Indian mobile contract: ${result.invalid}`);
    console.log(`Canonical duplicate groups: ${result.canonicalDuplicates}`);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Diagnostic failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { diagnose };
